/**
 * Unit & DOM tests for Composer / Standby shortcuts, queued-input recall, Ctrl+L wiring,
 * COMPOSER_DOCK_SLOT, unified busy send/stop controls, and ModelPickerControl runtime filtering.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type {
  ComposerScopeProps,
  ConversationDetail,
  ConversationLive,
  ConversationSummary,
  Profile,
  QueuedConversationInput,
  SkillSummary,
} from '@helmx/protocol'
import { COMPOSER_DOCK_SLOT } from '@helmx/protocol'
import {
  canRecallOnArrowUp,
  isCaretAtFirstLine,
  isComposerSubmitEnterEvent,
  isPlainArrowUpEvent,
  latestRecallableQueuedInput,
} from '../src/conversation/keybindings-model.js'
import {
  resolveStandbyEffectiveModel,
  resolveStandbyThinkingLevel,
  resetStandbyDrafts,
} from '../src/conversation/standby-model.js'
import {
  findVisibleComposerEditor,
  readComposerText,
  typeComposerText,
  waitForComposerEditor,
} from './helpers/composer-editor-harness.js'
import {
  actClick,
  actKey,
  ensureHappyDom,
  flushAct,
  flushMacrotask,
  mountDomRoot,
  waitForCondition,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { withFetchStub } from './helpers/fetch-stub.js'
import { jsonResponse, makeAsk, makeConversation, makePlugin, makeTestStore } from './helpers/fixtures.js'

ensureHappyDom()

const { renderToStaticMarkup } = await import('react-dom/server')
const { conversationsApi } = await import('../src/lib/api.js')
const { seedPluginClientModule } = await import('../src/lib/plugin-client.js')
const {
  usePluginContext,
  initialModelActiveIndex,
  resolveEffectiveThinkingLevel,
  stepActiveIndex,
  ModelPickerControl,
} =
  await import('@helmx/plugin-client')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { HelmxExternalStoreContext } = await import('./helpers/store.js')
const { Composer } = await import('../src/conversation/Composer.js')
const { ComposerSendControls } = await import('../src/conversation/ComposerSendControls.js')
const { AgentStandbyPane } = await import('../src/conversation/AgentStandbyPane.js')

const e = React.createElement
const HELMX_SHORTCUT_EVENT = 'helmx:shortcut'

describe('composer-keybindings', () => {
  test('keybindings-model: strict one-shortcut-per-function matching for Up and Enter', () => {
    const base = { key: '', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false }
    assert.equal(isPlainArrowUpEvent({ ...base, key: 'ArrowUp' }), true)
    for (const mod of [{ altKey: true }, { ctrlKey: true }, { metaKey: true }, { shiftKey: true }]) {
      assert.equal(isPlainArrowUpEvent({ ...base, key: 'ArrowUp', ...mod }), false)
    }
    assert.equal(isComposerSubmitEnterEvent({ key: 'Enter', shiftKey: false, altKey: false }), true)
    assert.equal(isComposerSubmitEnterEvent({ key: 'Enter', shiftKey: true, altKey: false }), false)
    assert.equal(isComposerSubmitEnterEvent({ key: 'Enter', shiftKey: false, altKey: true }), false)
  })

  test('keybindings-model: canRecallOnArrowUp passes only for an empty draft on the first line', () => {
    assert.equal(isCaretAtFirstLine('', 0), true)
    assert.equal(isCaretAtFirstLine('hello', 3), true)
    assert.equal(isCaretAtFirstLine('line1\nline2', 6), false)
    assert.equal(canRecallOnArrowUp('', 0), true)
    assert.equal(canRecallOnArrowUp('', null), true)
    assert.equal(canRecallOnArrowUp('draft', 0), false)
    assert.equal(canRecallOnArrowUp('\nsecond', 1), false)
  })

  test('keybindings-model: latestRecallableQueuedInput skips trigger and takes the newest human or agent queued input', () => {
    const q = (
      id: string,
      submissionId: string,
      origin: QueuedConversationInput['origin'],
      createdAt: number,
    ): QueuedConversationInput => ({
      id, submissionId, text: `msg-${id}`, mode: 'followUp', origin, createdAt,
    })
    assert.equal(latestRecallableQueuedInput(undefined), undefined)
    assert.equal(latestRecallableQueuedInput([]), undefined)
    assert.equal(latestRecallableQueuedInput([q('t1', '2', 'trigger', 20)]), undefined)
    assert.equal(latestRecallableQueuedInput([q('a1', '1', 'agent', 10), q('t1', '2', 'trigger', 20)])?.id, 'a1')
    assert.equal(
      latestRecallableQueuedInput([
        q('h1', '10', 'human', 100),
        q('h2', '11', 'human', 200),
        q('a1', '12', 'agent', 300),
        q('t1', '13', 'trigger', 400),
      ])?.id,
      'a1',
    )
    assert.equal(latestRecallableQueuedInput([q('a1', '12', 'agent', 150), q('h2', '11', 'human', 200)])?.id, 'h2')
    assert.equal(latestRecallableQueuedInput([q('h1', '10', 'human', 50), q('a2', '11', 'agent', 50)])?.id, 'a2')
  })

  test('keybindings-model: an unsupported thinking level clamps to the nearest supported level like the kernel', () => {
    assert.equal(resolveEffectiveThinkingLevel(['minimal', 'high'], 'max'), 'high')
    assert.equal(resolveEffectiveThinkingLevel(['off', 'low'], 'xhigh'), 'low')
    assert.equal(resolveEffectiveThinkingLevel(['minimal', 'high'], ''), '')
  })

  test('keybindings-model: initialModelActiveIndex / stepActiveIndex', () => {
    const items = [{ id: 'a/1' }, { id: 'b/2' }, { id: 'c/3' }]
    assert.equal(initialModelActiveIndex(items, ''), -1)
    assert.equal(initialModelActiveIndex(items, '   '), -1)
    assert.equal(initialModelActiveIndex(items, 'b'), 0)
    assert.equal(initialModelActiveIndex([], 'b'), -1)
    assert.deepEqual(
      [stepActiveIndex(-1, 3, 1), stepActiveIndex(-1, 3, -1), stepActiveIndex(2, 3, 1), stepActiveIndex(0, 3, -1)],
      [0, 2, 0, 2],
    )
  })

  const originalPatch = conversationsApi.patch
  const originalSubmitInput = conversationsApi.submitInput
  const originalWithdraw = conversationsApi.withdraw
  const originalAbort = conversationsApi.abort
  const originalMatchMedia = window.matchMedia
  const mountedRoots: MountedDomRoot[] = []

  afterEach(() => {
    for (const m of mountedRoots.splice(0)) m.unmount()
    document.body.innerHTML = ''
    conversationsApi.patch = originalPatch
    conversationsApi.submitInput = originalSubmitInput
    conversationsApi.withdraw = originalWithdraw
    conversationsApi.abort = originalAbort
    window.matchMedia = originalMatchMedia
    resetStandbyDrafts()
  })

  const makeConv = (overrides: Partial<ConversationSummary> = {}) =>
    makeConversation({
      id: 1,
      title: '测试会话',
      cwd: '/tmp',
      model: 'faux/m2',
      thinkingLevel: 'off',
      createdAt: 1,
      updatedAt: 1,
      ...overrides,
    })

  const makeModels = () => [
    { id: 'faux/m1', provider: 'faux', modelId: 'm1', available: true, thinkingLevels: ['off', 'low', 'high'] },
    {
      id: 'faux/m2',
      provider: 'faux',
      modelId: 'm2',
      available: true,
      thinkingLevels: ['off', 'low', 'medium', 'high'],
    },
    { id: 'faux/m3', provider: 'faux', modelId: 'm3', available: true, thinkingLevels: ['off', 'max'] },
  ]

  const toggleModelPicker = (panel: 'primary' | 'split') =>
    act(async () => {
      window.dispatchEvent(new CustomEvent(HELMX_SHORTCUT_EVENT, { detail: { action: 'toggle-model-picker', panel } }))
    })

  async function mountTree(node: React.ReactElement, panel?: 'primary' | 'split'): Promise<HTMLElement> {
    const m = await mountDomRoot(node)
    if (panel !== undefined) m.host.setAttribute('data-helmx-panel', panel)
    mountedRoots.push(m)
    if (m.host.querySelector('.composer-editor-host') !== null) await waitForComposerEditor(m.host)
    return m.host
  }

  function stubMatchMedia(isMobile: boolean): void {
    window.matchMedia = ((media: string) => ({
      matches: media.includes('max-width: 680px') ? isMobile : false,
      media,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia
  }

  test('Ctrl+L: precisely toggles the ModelPicker per data-helmx-panel in split view, auto-focuses search and supports ↑↓Enter picking', async () => {
    const patched: Array<{ id: number; body: Record<string, unknown> }> = []
    conversationsApi.patch = (async (id, body) => {
      patched.push({ id, body: body as Record<string, unknown> })
      return makeConv({ id, ...body })
    }) as typeof conversationsApi.patch

    const primaryConv = makeConv({ id: 1, model: 'faux/m2' })
    const splitConv = makeConv({ id: 2, model: 'faux/m2' })
    const store = makeTestStore({
      conversations: [primaryConv, splitConv],
      models: makeModels(),
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      rightTarget: { kind: 'conversation', conversationId: 2 },
    })

    const primaryHost = await mountTree(
      e(HostStoreProviders, { value: store }, e(Composer, { conversation: primaryConv, prefill: null })),
      'primary',
    )
    const splitHost = await mountTree(
      e(HostStoreProviders, { value: store }, e(Composer, { conversation: splitConv, prefill: null })),
      'split',
    )
    const primaryTa = findVisibleComposerEditor(primaryHost)!
    const splitTa = findVisibleComposerEditor(splitHost)!

    let bubbledToWindow = false
    const windowSpy = (ev: KeyboardEvent) => { if (ev.ctrlKey && ev.key.toLowerCase() === 'l') bubbledToWindow = true }
    window.addEventListener('keydown', windowSpy)
    try {
      await actKey(splitTa, 'l', { ctrlKey: true })
      assert.equal(bubbledToWindow, true)
    } finally {
      window.removeEventListener('keydown', windowSpy)
    }

    await toggleModelPicker('split')
    assert.equal(primaryHost.querySelector('button.composer-model-button')?.getAttribute('aria-expanded'), 'false')
    assert.equal(splitHost.querySelector('button.composer-model-button')?.getAttribute('aria-expanded'), 'true')

    const popover = document.body.querySelector<HTMLElement>('.composer-model-popover')!
    const searchInput = popover.querySelector<HTMLInputElement>('input[aria-label="Search models"]')!
    assert.ok(document.activeElement === searchInput)
    const modelRows = [...popover.querySelectorAll<HTMLElement>('.composer-model-row')]
    assert.equal(modelRows.length, 3)
    assert.equal(modelRows.some((r) => r.classList.contains('popover-item-active')), false)
    const rowMainByTitle = (pop: Element, id: string) =>
      [...pop.querySelectorAll<HTMLButtonElement>('.composer-model-row-main')].find((b) => b.title.includes(id))!
    const currentMain = rowMainByTitle(popover, 'faux/m2')
    assert.equal(currentMain.getAttribute('aria-current'), 'true')
    assert.ok(currentMain.querySelector('.composer-model-row-check') !== null)

    await actKey(searchInput, 'ArrowUp')
    assert.equal(modelRows[2]!.classList.contains('popover-item-active'), true)
    await actKey(searchInput, 'Enter')
    assert.deepEqual(patched, [{ id: 2, body: { model: 'faux/m3' } }])
    assert.ok(document.body.querySelector('.composer-model-popover') === null)
    await waitForCondition(() => document.activeElement === splitTa)

    await toggleModelPicker('split')
    await actClick(rowMainByTitle(document.body.querySelector('.composer-model-popover')!, 'faux/m1'))
    assert.deepEqual(patched[1], { id: 2, body: { model: 'faux/m1' } })
    assert.ok(document.body.querySelector('.composer-model-popover') === null)
    await waitForCondition(() => document.activeElement === splitTa)

    await toggleModelPicker('split')
    const m3Row =
      [...document.body.querySelectorAll<HTMLElement>('.composer-model-popover .composer-model-row')].find((r) =>
      r.querySelector<HTMLButtonElement>('.composer-model-row-main')?.title.includes('faux/m3'),
    )!
    await actClick([...m3Row.querySelectorAll<HTMLButtonElement>('.composer-model-level-chip')].find((b) => b.textContent?.trim() === 'max'))
    assert.deepEqual(patched[2], { id: 2, body: { model: 'faux/m3', thinkingLevel: 'max' } })
    assert.ok(document.body.querySelector('.composer-model-popover') === null)
    await waitForCondition(() => document.activeElement === splitTa)

    await toggleModelPicker('split')
    await actKey(document.body.querySelector('.composer-model-popover input[aria-label="Search models"]'), 'Escape')
    assert.equal(patched.length, 3)
    assert.ok(document.body.querySelector('.composer-model-popover') === null)
    await waitForCondition(() => document.activeElement === splitTa)

    await toggleModelPicker('split')
    assert.ok(document.body.querySelector('.composer-model-popover') !== null)
    await toggleModelPicker('split')
    assert.ok(document.body.querySelector('.composer-model-popover') === null)
    await waitForCondition(() => document.activeElement === splitTa)

    await toggleModelPicker('split')
    let escLeaked = false
    const escSpy = (ev: KeyboardEvent) => { if (ev.key === 'Escape') escLeaked = true }
    window.addEventListener('keydown', escSpy)
    try {
      await actKey(document.body.querySelector('input[aria-label="Search models"]'), 'Escape')
      assert.ok(document.body.querySelector('.composer-model-popover') === null)
      assert.equal(escLeaked, false)
      await waitForCondition(() => document.activeElement === splitTa)
      assert.ok(document.activeElement !== primaryTa)
    } finally {
      window.removeEventListener('keydown', escSpy)
    }
  })

  test('Shift+Tab leaves the browser default available in the conversation composer', async () => {
    const patched: Array<Record<string, unknown>> = []
    conversationsApi.patch = (async (_id, body) => {
      patched.push(body as Record<string, unknown>)
      return makeConv(body)
    }) as typeof conversationsApi.patch
    const conv = makeConv({ id: 1, model: 'faux/m2', thinkingLevel: 'off' })
    const host = await mountTree(e(
      HostStoreProviders,
      { value: makeTestStore({ conversations: [conv], models: makeModels() }) },
      e(Composer, { conversation: conv, prefill: null }),
    ))
    const ev = await actKey(findVisibleComposerEditor(host)!, 'Tab', { shiftKey: true })
    assert.equal(ev.defaultPrevented, false)
    assert.equal(patched.length, 0)
  })

  test('↑ (empty draft, first line): withdraws the newest human or agent queued input and prefills, without the history-rollback banner', async () => {
    const withdrawCalls: Array<{ id: number; subId: string | number }> = []
    conversationsApi.withdraw = (async (id, subId) => {
      withdrawCalls.push({ id, subId })
      return { status: 'withdrawn' }
    }) as typeof conversationsApi.withdraw

    const conv = makeConv({ id: 7, status: 'working' })
    const detail: ConversationDetail = {
      ...conv,
      entries: [{ id: '1', kind: 'helmx.input', data: { text: '更早的历史提问', origin: 'human' } }],
    }
    const live: ConversationLive = {
      conversationId: 7,
      text: '正在输出',
      tools: [],
      updatedAt: 100,
      queuedInputs: [
        { id: 'q-1', submissionId: '21', text: '第一条排队', mode: 'followUp', origin: 'human', createdAt: 10 },
        {
          id: 'q-2',
          submissionId: '22',
          text: '最新人类插话',
          mode: 'steer',
          origin: 'human',
          createdAt: 20,
          attachments: [{ id: 'art-9', name: 'spec.md', mimeType: 'text/markdown', size: 128 }],
        },
        { id: 'q-t', submissionId: '24', text: '定时触发', mode: 'followUp', origin: 'trigger', createdAt: 30 },
      ],
    }
    const store = makeTestStore({
      conversations: [conv],
      conversationDetails: { 7: detail },
      conversationLives: { 7: live },
    })
    const host = await mountTree(e(
      HostStoreProviders,
      { value: store },
      e(Composer, { conversation: conv, prefill: null }),
    ))
    const ta = findVisibleComposerEditor(host)!

    await actKey(ta, 'ArrowUp', { altKey: true })
    assert.equal(withdrawCalls.length, 0)
    await typeComposerText(ta, '正在输入的新草稿')
    await actKey(ta, 'ArrowUp')
    assert.equal(withdrawCalls.length, 0)

    await typeComposerText(ta, '')
    await actKey(ta, 'ArrowUp')
    await flushAct(1)
    assert.deepEqual(withdrawCalls, [{ id: 7, subId: '22' }])
    assert.equal(readComposerText(ta), '最新人类插话')
    assert.ok(host.textContent?.includes('spec.md') && host.querySelector('.composer-edit-banner') === null)

    await actClick(host.querySelector<HTMLButtonElement>('button[aria-label="Remove attachment spec.md"]'))
    const agentLive: ConversationLive = {
      conversationId: 7,
      text: '正在输出',
      tools: [],
      updatedAt: 101,
      queuedInputs: [
        { id: 'q-2', submissionId: '22', text: '最新人类插话', mode: 'steer', origin: 'human', createdAt: 20 },
        { id: 'q-3', submissionId: '23', text: 'agent 后台指令', mode: 'followUp', origin: 'agent', createdAt: 35 },
      ],
    }
    act(() => { store.updateLive((prev) => ({
      ...prev,
      conversationLives: { ...prev.conversationLives, 7: agentLive },
    })) })
    await typeComposerText(ta, '')
    await actKey(ta, 'ArrowUp')
    await flushAct(1)
    assert.deepEqual(withdrawCalls, [{ id: 7, subId: '22' }, { id: 7, subId: '23' }])
    assert.equal(readComposerText(ta), 'agent 后台指令')
  })

  test('↑ (no recallable queued input): falls back to editing the previous historical human message', async () => {
    const conv = makeConv({ id: 8, status: 'idle' })
    const store = makeTestStore({
      conversations: [conv],
      conversationDetails: { 8: {
        ...conv,
        entries: [{ id: '5', kind: 'helmx.input', data: { text: '历史提问五', origin: 'human' } }],
      } },
      conversationLives: { 8: {
        conversationId: 8,
        text: '',
        tools: [],
        updatedAt: 50,
        queuedInputs: [{
          id: 'q-agent',
          submissionId: '31',
          text: '仅后台触发',
          mode: 'followUp',
          origin: 'trigger',
          createdAt: 40,
        }],
      } },
    })
    const host = await mountTree(e(
      HostStoreProviders,
      { value: store },
      e(Composer, { conversation: conv, prefill: null }),
    ))
    const ta = findVisibleComposerEditor(host)!
    await actKey(ta, 'ArrowUp')
    assert.equal(readComposerText(ta), '历史提问五')
    assert.ok(host.querySelector('.composer-edit-banner') !== null)
  })

  test('Esc layering: closing the slash popover and cancelling history editing both stopPropagation; only idle without popovers bubbles outward', async () => {
    const conv = makeConv({ id: 9, status: 'working' })
    const store = makeTestStore({
      conversations: [conv],
      conversationDetails: { 9: {
        ...conv,
        entries: [{ id: '2', kind: 'helmx.input', data: { text: '旧消息', origin: 'human' } }],
      } },
    })
    const host = await mountTree(e(
      HostStoreProviders,
      { value: store },
      e(Composer, { conversation: conv, prefill: null }),
    ))
    const ta = findVisibleComposerEditor(host)!
    let windowEscCount = 0
    const onWinEsc = (ev: KeyboardEvent) => { if (ev.key === 'Escape') windowEscCount++ }
    window.addEventListener('keydown', onWinEsc)
    try {
      await actKey(ta, 'ArrowUp')
      assert.ok(host.querySelector('.composer-edit-banner') !== null)
      await actKey(ta, 'Escape')
      assert.ok(host.querySelector('.composer-edit-banner') === null && readComposerText(ta) === '' &&
        windowEscCount === 0)

      await typeComposerText(ta, '/')
      assert.ok(host.querySelector('.composer-popover') !== null)
      await actKey(ta, 'Escape')
      assert.ok(host.querySelector('.composer-popover') === null && windowEscCount === 0)

      await typeComposerText(ta, '')
      await actKey(ta, 'Escape')
      assert.equal(windowEscCount, 1)
    } finally {
      window.removeEventListener('keydown', onWinEsc)
    }
  })

  test('COMPOSER_DOCK_SLOT: renders directly above AskDock receiving ComposerScopeProps; mobile never tucks it into the more menu', () => {
    stubMatchMedia(true)
    function DockProbe(props: ComposerScopeProps) {
      const ctx = usePluginContext()
      return e('div', { className: 'dock-probe', 'data-probe': 'dock' }, `dock-conv:${props.conversation.id}:ctx:${ctx.composer !== undefined}`)
    }
    seedPluginClientModule('builtin:workflow', 'tray.tsx', { DockProbe })

    const conv = makeConv({ id: 12, status: 'working' })
    const store = makeTestStore({
      conversations: [conv],
      pendingAsks: [makeAsk({ id: 'ask-1', conversationId: 12, title: '需要审批', fields: [] })],
      uiContributions: [{
        pluginId: 'builtin:workflow',
        surface: 'plugin.slot',
        spec: { id: 'active-tray', target: COMPOSER_DOCK_SLOT, client: { module: 'tray.tsx', export: 'DockProbe' } },
      }],
    })
    const html = renderToStaticMarkup(e(
      HostStoreProviders,
      { value: store },
      e(Composer, { conversation: conv, prefill: null }),
    ))
    const [dockAt, askAt, extrasAt] = [
      'composer-dock-slot',
      'ask-dock-stack',
      'composer-extras',
    ].map((s) => html.indexOf(s))
    assert.ok(dockAt! >= 0 && askAt! > dockAt! && (extrasAt! < 0 || dockAt! < extrasAt!))
    assert.match(html, /dock-conv:12:ctx:true/)
  })

  test('ComposerSendControls: busy with input uniformly renders .composer-busy-actions (standalone Stop + split Steer button + 2-item dropdown) across mobile and desktop, hiding keyboard hints on mobile/touch', async () => {
    const sent: Array<string | undefined> = []
    let aborted = 0
    for (const isMobileViewport of [true, false]) {
      stubMatchMedia(isMobileViewport)
      sent.length = 0
      aborted = 0
      const host = await mountTree(
        e(HelmxExternalStoreContext.Provider, { value: makeTestStore() }, e(ComposerSendControls, {
          working: true,
          editingEntryId: null,
          sending: false,
          uploading: 0,
          envBlocker: { blocked: false, reason: null },
          text: '测试指令',
          send: async (mode) => { sent.push(mode) },
          abortTurn: async () => { aborted += 1 },
        })),
      )
      const busyActions = host.querySelector<HTMLElement>('.composer-busy-actions')!
      assert.ok(busyActions.querySelector('.composer-busy-queue-btn') === null)
      const stopBtn = busyActions.querySelector<HTMLButtonElement>('button.btn-send.composer-abort-button')!
      const splitMain =
        busyActions.querySelector<HTMLButtonElement>(
          '.composer-split-send button.composer-split-main.composer-steer-action'
        )!
      const splitTrigger =
        busyActions.querySelector<HTMLButtonElement>('.composer-split-send button.composer-split-trigger')!
      assert.equal(stopBtn.getAttribute('aria-label'), 'Stop the current execution')
      assert.equal(splitMain.textContent?.trim(), 'Steer')
      assert.equal(splitMain.getAttribute('aria-label'), 'Steer')
      assert.equal(
        splitMain.getAttribute('title'),
        isMobileViewport ? 'Inject at the next step boundary' : 'Inject at the next step boundary (Enter)',
      )

      await actClick(stopBtn)
      await actClick(splitMain)
      assert.equal(aborted, 1)
      assert.deepEqual(sent, ['steer'])

      await act(async () => { splitTrigger.dispatchEvent(new PointerEvent(
        'pointerdown',
        { button: 0, bubbles: true, cancelable: true },
      )) })
      const menuContent = document.body.querySelector<HTMLElement>('.composer-busy-dropdown-content')!
      const menuItems = [...menuContent.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      assert.equal(menuItems.length, 2)
      assert.equal(menuContent.querySelectorAll('[role="separator"]').length, 0)
      assert.match(menuItems[0]!.textContent ?? '', /Steer/)
      const queueItem = menuContent.querySelector<HTMLElement>('.composer-queue-button')!
      assert.ok(queueItem === menuItems[1]!)
      assert.match(queueItem.textContent ?? '', /Queue send/)
      if (isMobileViewport) {
        assert.ok(menuItems[0]!.querySelector('.helmx-kbd') === null)
        assert.ok(queueItem.querySelector('.helmx-kbd') === null)
        assert.equal(queueItem.getAttribute('title'), 'Handle after the current turn ends')
      } else {
        assert.equal(menuItems[0]!.querySelector('.helmx-kbd')?.textContent, 'Enter')
        assert.equal(queueItem.querySelector('.helmx-kbd')?.textContent, 'Ctrl+Enter')
        assert.equal(queueItem.getAttribute('title'), 'Handle after the current turn ends (Ctrl+Enter)')
      }

      await actClick(queueItem)
      assert.deepEqual(sent, ['steer', 'followUp'])
    }
  })

  test('Standby pane: inherits the global default model glm-5.3·max; leaves Shift+Tab to the browser and supports Ctrl+L and static /skill completion', async () => {
    assert.equal(resolveStandbyEffectiveModel(undefined, undefined, 'magpie/auto/glm-5.3'), 'magpie/auto/glm-5.3')
    assert.equal(resolveStandbyEffectiveModel(undefined, 'p/m1', 'magpie/auto/glm-5.3'), 'p/m1')
    assert.equal(resolveStandbyEffectiveModel('d/m2', 'p/m1', 'magpie/auto/glm-5.3'), 'd/m2')
    assert.equal(resolveStandbyThinkingLevel(['off', 'high', 'max'], undefined, undefined, undefined, 'max'), 'max')
    assert.equal(resolveStandbyThinkingLevel(['off', 'high', 'max'], undefined, 'high', 'max', 'low'), 'high')
    assert.equal(resolveStandbyThinkingLevel(['off', 'high', 'max'], 'max', 'high', 'low', 'off'), 'max')

    const profile: Profile = { id: 'assistant', name: '个人助理' }
    const skills: SkillSummary[] = [
      { id: 'review', name: '代码审查', references: [] },
      { id: 'herdr-only', name: '终端工具', references: [], managedByPlugin: 'builtin:herdr' },
    ]
    await withFetchStub(
      async (input) =>
        String(input) === '/api/models/default'
          ? jsonResponse({ defaultModel: 'magpie/auto/glm-5.3', defaultThinkingLevel: 'max', modelThinkingLevels: {} })
          : jsonResponse({}),
      async () => {
        const store = makeTestStore({
          profiles: [profile],
          skills,
          plugins: [
            makePlugin({ id: 'builtin:mentions', name: 'mentions' }),
            makePlugin({ id: 'builtin:herdr', name: 'herdr', enabled: false }),
          ],
          models: [{
            id: 'magpie/auto/glm-5.3',
            provider: 'magpie',
            modelId: 'auto/glm-5.3',
            available: true,
            thinkingLevels: ['off', 'low', 'medium', 'high', 'max'],
          }],
          modelDefaults: { defaultModel: 'magpie/auto/glm-5.3', defaultThinkingLevel: 'max', modelThinkingLevels: {} },
          uiContributions: [{
            pluginId: 'builtin:memory',
            surface: 'composer.completer',
            spec: { id: 'mem', label: '记忆', trigger: '@', source: { kind: 'doc', name: 'refs', itemsField: 'items' } },
          }],
          pluginDocs: { 'builtin:memory/refs': { items: [{ id: 'm-1', label: '@memory', insertText: '@memory ' }] } },
        })
        const host = await mountTree(
          e(HostStoreProviders, { value: store }, e(AgentStandbyPane, { profileId: 'assistant', isSplit: true })),
          'split',
        )
        await waitForCondition(() => /glm-5\.3/.test(host.querySelector<HTMLButtonElement>('button.composer-model-button')?.textContent ?? ''))

        const modelBtn = host.querySelector<HTMLButtonElement>('button.composer-model-button')!
        assert.match(modelBtn.textContent ?? '', /glm-5\.3/)
        assert.match(modelBtn.textContent ?? '', /· max/)

        const ta = findVisibleComposerEditor(host)!
        assert.equal((await actKey(ta, 'Tab', { shiftKey: true })).defaultPrevented, false)
        assert.equal(host.querySelector('.composer-model-level')?.textContent, '· max')

        await toggleModelPicker('primary')
        assert.ok(document.body.querySelector('.composer-model-popover') === null)
        await toggleModelPicker('split')
        const popover = document.body.querySelector<HTMLElement>('.composer-model-popover')!
        assert.ok(popover.querySelector('button.composer-model-refresh-btn') !== null)
        assert.ok(document.activeElement === popover.querySelector('input[aria-label="Search models"]'))
        await toggleModelPicker('split')
        assert.ok(document.body.querySelector('.composer-model-popover') === null)

        await typeComposerText(ta, '/rev')
        await flushMacrotask()
        const slashPopover = host.querySelector<HTMLElement>('.composer-popover')!
        assert.match(slashPopover.textContent ?? '', /\/skill:review/)
        assert.doesNotMatch(slashPopover.textContent ?? '', /herdr-only/)
        await actKey(ta, 'Enter')
        assert.equal(readComposerText(ta), '/skill:review ')

        await typeComposerText(ta, '/skill:review @mem')
        await flushAct(1)
        await act(async () => { ta.blur(); ta.focus() })
        assert.match(host.querySelector('.composer-completion-popover')?.textContent ?? '', /@memory/)
        await actKey(ta, 'Enter')
        assert.equal(readComposerText(ta), '/skill:review @memory ')
      },
    )
  })

  test('Composer submit keys: Enter steer, Ctrl/Cmd+Enter followUp, Shift+Enter newline, Alt+Enter alias forbidden', async () => {
    const submitted: Array<Record<string, unknown>> = []
    conversationsApi.submitInput = (async (_id, payload) => {
      submitted.push(payload as unknown as Record<string, unknown>)
      return { submissionId: 's-1' }
    }) as typeof conversationsApi.submitInput

    const conv = makeConv({ id: 20, status: 'working' })
    const host = await mountTree(e(
      HostStoreProviders,
      { value: makeTestStore({ conversations: [conv] }) },
      e(Composer, { conversation: conv, prefill: null }),
    ))
    const ta = findVisibleComposerEditor(host)!

    await typeComposerText(ta, '待验证')
    await actKey(ta, 'Enter', { shiftKey: true })
    await actKey(ta, 'Enter', { altKey: true })
    assert.equal(submitted.length, 0)

    await actKey(ta, 'Enter')
    assert.equal(submitted.at(-1)?.whenBusy, 'steer')
    await typeComposerText(ta, '排队一')
    await actKey(ta, 'Enter', { ctrlKey: true })
    assert.equal(submitted.at(-1)?.whenBusy, 'followUp')
    await typeComposerText(ta, '排队二')
    await actKey(ta, 'Enter', { metaKey: true })
    assert.equal(submitted.at(-1)?.whenBusy, 'followUp')
  })

  test('CompletionPopover: Esc closes the completion popover and stopPropagation keeps it from the outer layer', async () => {
    const conv = makeConv({ id: 21, status: 'working' })
    const store = makeTestStore({
      conversations: [conv],
      uiContributions: [{
        pluginId: 'p1',
        surface: 'composer.completer',
        spec: { id: 'c1', label: '记忆', trigger: '@', source: { kind: 'doc', name: 'cat', itemsField: 'items' } },
      }],
      pluginDocs: { 'p1/cat': { items: [{ id: 'm1', label: '@记忆', insertText: '@记忆 ' }] } },
    })
    const host = await mountTree(e(
      HostStoreProviders,
      { value: store },
      e(Composer, { conversation: conv, prefill: null }),
    ))
    const ta = findVisibleComposerEditor(host)!
    let leakedEsc = 0
    const spy = (ev: KeyboardEvent) => { if (ev.key === 'Escape') leakedEsc++ }
    window.addEventListener('keydown', spy)
    try {
      await typeComposerText(ta, '@')
      await flushAct(1)
      assert.ok(host.querySelector('.composer-completion-popover') !== null)
      await actKey(ta, 'Escape')
      assert.ok(host.querySelector('.composer-completion-popover') === null && leakedEsc === 0)
    } finally {
      window.removeEventListener('keydown', spy)
    }
  })

  test('ModelPickerControl filters unavailable and disabled models at runtime; the refresh button triggers /api/models/refresh and refreshAssets', async () => {
    let refreshPostCount = 0
    let modelsRefCount = 0
    await withFetchStub(async (input, init) => {
      if (String(input) === '/api/models/refresh' && init?.method === 'POST') {
        refreshPostCount += 1
        return jsonResponse({ errors: {}, models: [], providerCatalog: [], providers: [], aborted: false })
      }
      if (String(input) === '/api/models') {
        modelsRefCount += 1
        return jsonResponse({ models: [] })
      }
      return jsonResponse({})
    }, async () => {
      const store = makeTestStore({
        models: [
          {
            id: 'faux/enabled-model',
            provider: 'faux',
            modelId: 'enabled-model',
            available: true,
            thinkingLevels: ['off'],
          },
          {
            id: 'faux/disabled-model',
            provider: 'faux',
            modelId: 'disabled-model',
            available: true,
            disabled: true,
            thinkingLevels: ['off'],
          },
          {
            id: 'faux/unavailable-model',
            provider: 'faux',
            modelId: 'unavailable-model',
            available: false,
            thinkingLevels: ['off'],
          },
        ],
      })
      const host = await mountTree(
        <HostStoreProviders value={store}>
          <ModelPickerControl
            effectiveModel="faux/enabled-model"
            activeThinkingLevel="off"
            resetLabel="跟随默认"
            resetTitle="Restore defaults"
            buttonTitle="Switch model"
            onNotice={(message, tone) => { store.actions.pushNotice({
              type: 'notification',
              level: tone,
              title: message,
            }) }}
            onApply={() => {}}
            onResetDefault={() => {}}
          />
        </HostStoreProviders>,
      )
      await actClick(host.querySelector<HTMLButtonElement>('button.composer-model-button'))
      const popover = document.body.querySelector<HTMLElement>('.composer-model-popover')!
      const items = [...popover.querySelectorAll<HTMLButtonElement>('.composer-model-row-main')]
      assert.equal(items.some((el) => el.textContent?.includes('enabled-model')), true)
      assert.equal(items.some((el) => el.textContent?.includes('disabled-model')), false)
      assert.equal(items.some((el) => el.textContent?.includes('unavailable-model')), false)

      await actClick(popover.querySelector<HTMLButtonElement>('button.composer-model-refresh-btn'))
      assert.equal(refreshPostCount, 1)
      await waitForCondition(() => modelsRefCount > 0)
      assert.equal(store.getNotices().some((n) => n.title === 'Model catalog refreshed'), true)
    })
  })

  test('zh-CN locale: AgentStandbyPane renders the Chinese catalog copy', async () => {
    await withFetchStub(
      async (input) =>
        String(input) === '/api/models/default'
          ? jsonResponse({ defaultModel: 'magpie/auto/glm-5.3', defaultThinkingLevel: 'max', modelThinkingLevels: {} })
          : jsonResponse({}),
      async () => {
        const store = makeTestStore({
          locale: 'zh-CN',
          profiles: [{ id: 'assistant', name: '个人助理' }],
          models: [{
            id: 'magpie/auto/glm-5.3',
            provider: 'magpie',
            modelId: 'auto/glm-5.3',
            available: true,
            thinkingLevels: ['off', 'low', 'medium', 'high', 'max'],
          }],
          modelDefaults: { defaultModel: 'magpie/auto/glm-5.3', defaultThinkingLevel: 'max', modelThinkingLevels: {} },
        })
        const host = await mountTree(e(
          HostStoreProviders,
          { value: store },
          e(AgentStandbyPane, { profileId: 'assistant' }),
        ))
        await waitForCondition(() => host.querySelector<HTMLButtonElement>('button.composer-model-button')?.getAttribute('title')?.includes('magpie/auto/glm-5.3') === true)
        assert.ok(host.textContent?.includes('发送首条消息后创建会话'))
        const ta = findVisibleComposerEditor(host)!
        assert.equal(ta.getAttribute('aria-label'), '向 个人助理 输入首条消息')
        assert.equal(ta.placeholder, '描述任务，或用 Ctrl+V 粘贴附件')
        assert.ok(host.textContent?.includes('默认环境') && host.textContent?.includes('自定义'))
        assert.equal(
          host.querySelector<HTMLButtonElement>('button.composer-model-button')!.getAttribute('title'),
          '当前模型：magpie/auto/glm-5.3 · 思考 max (Ctrl+L)',
        )
        const sendBtn = host.querySelector<HTMLButtonElement>('button.btn-send')!
        assert.equal(sendBtn.getAttribute('aria-label'), '发送')
        assert.equal(sendBtn.getAttribute('title'), '发送 (Enter)；会话将在首次发送时创建')
      },
    )
  })

  test('zh-CN locale: ComposerSendControls unified busy controls render the Chinese copy', async () => {
    const sent: Array<string | undefined> = []
    let aborted = 0
    const zhHost = await mountTree(
      e(HelmxExternalStoreContext.Provider, { value: makeTestStore({ locale: 'zh-CN' }) }, e(ComposerSendControls, {
        working: true,
        editingEntryId: null,
        sending: false,
        uploading: 0,
        envBlocker: { blocked: false, reason: null },
        text: '中文指令',
        send: async (mode) => { sent.push(mode) },
        abortTurn: async () => { aborted += 1 },
      })),
    )
    const stopBtn = zhHost.querySelector<HTMLButtonElement>('.composer-busy-actions button.composer-abort-button')!
    const steerBtn = zhHost.querySelector<HTMLButtonElement>('.composer-busy-actions button.composer-split-main')!
    const trigger = zhHost.querySelector<HTMLButtonElement>('.composer-busy-actions button.composer-split-trigger')!
    assert.ok(zhHost.querySelector('.composer-busy-queue-btn') === null)
    assert.equal(stopBtn.getAttribute('aria-label'), '停止当前执行')
    assert.equal(steerBtn.textContent?.trim(), '插话')
    assert.equal(steerBtn.getAttribute('aria-label'), '插话引导')
    assert.equal(steerBtn.getAttribute('title'), '下一个步骤边界注入（Enter）')

    await act(async () => {
      stopBtn.click()
      steerBtn.click()
      trigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    const dropdown = document.body.querySelector<HTMLElement>('.composer-busy-dropdown-content')!
    const menuItems = [...dropdown.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    assert.equal(menuItems.length, 2)
    assert.match(menuItems[0]!.textContent ?? '', /插话引导/)
    const queueItem = dropdown.querySelector<HTMLElement>('.composer-queue-button')!
    assert.match(queueItem.textContent ?? '', /排队发送/)
    await actClick(queueItem)
    assert.equal(aborted, 1)
    assert.deepEqual(sent, ['steer', 'followUp'])

    // Idle send button omits keyboard hint on mobile/touch in zh-CN
    stubMatchMedia(true)
    const zhMobileIdle = await mountTree(
      e(HelmxExternalStoreContext.Provider, { value: makeTestStore({ locale: 'zh-CN' }) }, e(ComposerSendControls, {
        working: false,
        editingEntryId: null,
        sending: false,
        uploading: 0,
        envBlocker: { blocked: false, reason: null },
        text: '你好',
        send: async () => {},
        abortTurn: async () => {},
      })),
    )
    const idleSendBtn = zhMobileIdle.querySelector<HTMLButtonElement>('button.btn-send')!
    assert.equal(idleSendBtn.getAttribute('title'), '发送')
    assert.equal(idleSendBtn.getAttribute('aria-label'), '发送')
  })
})
