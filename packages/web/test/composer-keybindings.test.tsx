/**
 * Unit & DOM tests for Composer / Standby shortcuts, queued-input recall, Ctrl+L wiring,
 * COMPOSER_DOCK_SLOT, unified busy send/stop controls, and ModelPickerControl runtime filtering.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { act, createElement as e, type ReactElement } from 'react'
import type { ComposerScopeProps, ConversationSummary, QueuedConversationInput } from '@helmx/protocol'
import { COMPOSER_DOCK_SLOT } from '@helmx/protocol'
import { canRecallOnArrowUp, isCaretAtFirstLine, isComposerSubmitEnterEvent, isPlainArrowUpEvent, latestRecallableQueuedInput } from '../src/conversation/keybindings-model.js'
import { resolveStandbyEffectiveModel, resolveStandbyThinkingLevel } from '../src/conversation/agent-standby/standby-model.js'
import { resetStandbyDrafts } from '../src/conversation/agent-standby/standby-drafts.js'
import { findVisibleComposerEditor, readComposerText, typeComposerText } from './helpers/composer-editor-harness.js'
import { actClick, actKey, flushAct, flushMacrotask, mockMatchMedia, mountDomRoot, waitForCondition, type MockMatchMediaHandle, type MountedDomRoot } from './helpers/dom-harness.js'
import { withFetchStub } from './helpers/fetch-stub.js'
import { jsonResponse, makeAsk, makeConversation, makePlugin, makeTestStore } from './helpers/fixtures.js'

const { renderToStaticMarkup } = await import('react-dom/server')
const { conversationsApi } = await import('../src/lib/api.js')
const { seedPluginClientModule } = await import('../src/lib/plugin-client.js')
const { usePluginContext, initialModelActiveIndex, resolveEffectiveThinkingLevel, stepActiveIndex, ModelPickerControl } = await import('@helmx/plugin-client')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { HelmxExternalStoreContext } = await import('./helpers/store.js')
const { Composer } = await import('../src/conversation/Composer.js')
const { ComposerSendControls } = await import('../src/conversation/ComposerSendControls.js')
const { AgentStandbyPane } = await import('../src/conversation/AgentStandbyPane.js')

const q = <T extends Element = HTMLElement>(s: string, r: ParentNode = document) => r.querySelector<T>(s)
const qa = <T extends Element = HTMLElement>(s: string, r: ParentNode = document) => [...r.querySelectorAll<T>(s)]
const GLM53 = { id: 'magpie/auto/glm-5.3', provider: 'magpie', modelId: 'auto/glm-5.3', available: true, thinkingLevels: ['off', 'low', 'medium', 'high', 'max'] }
const GLM53_DEFAULTS = { defaultModel: 'magpie/auto/glm-5.3', defaultThinkingLevel: 'max', modelThinkingLevels: {} }

describe('composer-keybindings', () => {
  test('keybindings-model pure helpers: ArrowUp/Enter matching, recall eligibility, queued priority, thinking clamp, active index', () => {
    const base = { key: '', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false }
    assert.equal(isPlainArrowUpEvent({ ...base, key: 'ArrowUp' }), true)
    for (const mod of [{ altKey: true }, { ctrlKey: true }, { metaKey: true }, { shiftKey: true }]) assert.equal(isPlainArrowUpEvent({ ...base, key: 'ArrowUp', ...mod }), false)
    assert.deepEqual([isComposerSubmitEnterEvent({ key: 'Enter', shiftKey: false, altKey: false }), isComposerSubmitEnterEvent({ key: 'Enter', shiftKey: true, altKey: false }), isComposerSubmitEnterEvent({ key: 'Enter', shiftKey: false, altKey: true })], [true, false, false])
    assert.deepEqual([isCaretAtFirstLine('', 0), isCaretAtFirstLine('hello', 3), isCaretAtFirstLine('line1\nline2', 6), canRecallOnArrowUp('', 0), canRecallOnArrowUp('', null), canRecallOnArrowUp('draft', 0), canRecallOnArrowUp('\nsecond', 1)], [true, true, false, true, true, false, false])

    const qi = (id: string, submissionId: number, origin: QueuedConversationInput['origin'], createdAt: number): QueuedConversationInput => ({ id, submissionId, text: `msg-${id}`, mode: 'followUp', origin, createdAt })
    assert.deepEqual([
      latestRecallableQueuedInput(undefined), latestRecallableQueuedInput([]), latestRecallableQueuedInput([qi('t1', 2, 'trigger', 20)]),
      latestRecallableQueuedInput([qi('a1', 1, 'agent', 10), qi('t1', 2, 'trigger', 20)])?.id,
      latestRecallableQueuedInput([qi('h1', 10, 'human', 100), qi('h2', 11, 'human', 200), qi('a1', 12, 'agent', 300), qi('t1', 13, 'trigger', 400)])?.id,
      latestRecallableQueuedInput([qi('a1', 12, 'agent', 150), qi('h2', 11, 'human', 200)])?.id,
      latestRecallableQueuedInput([qi('h1', 10, 'human', 50), qi('a2', 11, 'agent', 50)])?.id,
      latestRecallableQueuedInput([{ ...qi('channel', 14, 'human', 400), channel: { pluginId: 'ext:channel' } }])?.id,
      latestRecallableQueuedInput([{ ...qi('newest', 12, 'human', 50), mode: 'steer' }, qi('earlier', 11, 'human', 50)])?.id,
    ], [undefined, undefined, undefined, undefined, 'h2', 'h2', 'h1', undefined, 'newest'])

    assert.deepEqual([resolveEffectiveThinkingLevel(['minimal', 'high'], 'max'), resolveEffectiveThinkingLevel(['off', 'low'], 'xhigh'), resolveEffectiveThinkingLevel(['minimal', 'high'], '')], ['high', 'low', ''])
    const items = [{ id: 'a/1' }, { id: 'b/2' }, { id: 'c/3' }]
    assert.deepEqual([initialModelActiveIndex(items, ''), initialModelActiveIndex(items, '   '), initialModelActiveIndex(items, 'b'), initialModelActiveIndex([], 'b')], [-1, -1, 0, -1])
    assert.deepEqual([stepActiveIndex(-1, 3, 1), stepActiveIndex(-1, 3, -1), stepActiveIndex(2, 3, 1), stepActiveIndex(0, 3, -1)], [0, 2, 0, 2])
  })

  const origApi = { patch: conversationsApi.patch, submit: conversationsApi.submitInput, withdraw: conversationsApi.withdraw, abort: conversationsApi.abort }
  const mountedRoots: MountedDomRoot[] = []
  let mediaMock: MockMatchMediaHandle | undefined

  afterEach(() => {
    for (const m of mountedRoots.splice(0)) m.unmount()
    document.body.innerHTML = ''
    Object.assign(conversationsApi, { patch: origApi.patch, submitInput: origApi.submit, withdraw: origApi.withdraw, abort: origApi.abort })
    mediaMock?.restore(); mediaMock = undefined; resetStandbyDrafts()
  })

  const makeConv = (overrides: Partial<ConversationSummary> = {}) =>
    makeConversation({ id: 1, title: '测试会话', cwd: '/tmp', model: 'faux/m2', thinkingLevel: 'off', createdAt: 1, updatedAt: 1, ...overrides })
  const makeModels = () => [
    { id: 'faux/m1', provider: 'faux', modelId: 'm1', available: true, thinkingLevels: ['off', 'low', 'high'] },
    { id: 'faux/m2', provider: 'faux', modelId: 'm2', available: true, thinkingLevels: ['off', 'low', 'medium', 'high'] },
    { id: 'faux/m3', provider: 'faux', modelId: 'm3', available: true, thinkingLevels: ['off', 'max'] },
  ]
  const toggleModelPicker = (panel: 'primary' | 'split') => act(async () => { window.dispatchEvent(new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-model-picker', panel } })) })
  const setMobile = (isMobile: boolean) => { mediaMock?.restore(); mediaMock = mockMatchMedia((m) => m.includes('max-width:') && isMobile) }

  async function mountTree(node: ReactElement, panel?: 'primary' | 'split'): Promise<HTMLElement> {
    const m = await mountDomRoot(node)
    if (panel) m.host.setAttribute('data-helmx-panel', panel)
    mountedRoots.push(m)
    return m.host
  }

  test('Ctrl+L toggles ModelPicker per panel in split view, auto-focuses search, supports ↑↓Enter/chip/Escape/stopPropagation', async () => {
    const patched: Array<{ id: number; body: Record<string, unknown> }> = []
    conversationsApi.patch = (async (id, body) => { patched.push({ id, body: body as Record<string, unknown> }); return makeConv({ ...body, id, model: body.model ?? undefined, thinkingLevel: body.thinkingLevel ?? undefined }) }) as typeof conversationsApi.patch
    const [c1, c2] = [makeConv({ id: 1 }), makeConv({ id: 2 })]
    const store = makeTestStore({ conversations: [c1, c2], models: makeModels(), primaryTarget: { kind: 'conversation', conversationId: 1 }, rightTarget: { kind: 'conversation', conversationId: 2 } })
    const primaryHost = await mountTree(e(HostStoreProviders, { value: store }, e(Composer, { conversation: c1, prefill: null })), 'primary')
    const splitHost = await mountTree(e(HostStoreProviders, { value: store }, e(Composer, { conversation: c2, prefill: null })), 'split')
    const [primaryTa, splitTa] = [findVisibleComposerEditor(primaryHost)!, findVisibleComposerEditor(splitHost)!]

    let bubbled = false
    const onWinL = (ev: KeyboardEvent) => { if (ev.ctrlKey && ev.key.toLowerCase() === 'l') bubbled = true }
    window.addEventListener('keydown', onWinL)
    try { await actKey(splitTa, 'l', { ctrlKey: true }); assert.equal(bubbled, true) } finally { window.removeEventListener('keydown', onWinL) }

    await toggleModelPicker('split')
    assert.deepEqual([q('button.composer-model-button', primaryHost)?.getAttribute('aria-expanded'), q('button.composer-model-button', splitHost)?.getAttribute('aria-expanded')], ['false', 'true'])

    const pop = q('.composer-model-popover', document.body)!
    const search = q<HTMLInputElement>('input[aria-label="Search models"]', pop)!
    const rows = qa('.composer-model-row', pop)
    const rowMain = (p: Element, id: string) => qa<HTMLButtonElement>('.composer-model-row-main', p).find((b) => b.title.includes(id))!
    assert.ok(document.activeElement === search && rows.length === 3 && !rows.some((r) => r.classList.contains('popover-item-active')))
    assert.ok(rowMain(pop, 'faux/m2').getAttribute('aria-current') === 'true' && q('.composer-model-row-check', rowMain(pop, 'faux/m2')) !== null)

    await actKey(search, 'ArrowUp'); assert.equal(rows[2]!.classList.contains('popover-item-active'), true)
    await actKey(search, 'Enter')
    assert.deepEqual(patched, [{ id: 2, body: { model: 'faux/m3' } }])
    assert.ok(q('.composer-model-popover', document.body) === null)
    await waitForCondition(() => document.activeElement === splitTa)

    await toggleModelPicker('split')
    await actClick(rowMain(q('.composer-model-popover', document.body)!, 'faux/m1'))
    assert.deepEqual(patched[1], { id: 2, body: { model: 'faux/m1' } })
    await waitForCondition(() => document.activeElement === splitTa)

    await toggleModelPicker('split')
    const m3Row = qa('.composer-model-popover .composer-model-row', document.body).find((r) => q<HTMLButtonElement>('.composer-model-row-main', r)?.title.includes('faux/m3'))!
    await actClick(qa<HTMLButtonElement>('.composer-model-level-chip', m3Row).find((b) => b.textContent?.trim() === 'max'))
    assert.deepEqual(patched[2], { id: 2, body: { model: 'faux/m3', thinkingLevel: 'max' } })
    await waitForCondition(() => document.activeElement === splitTa)

    await toggleModelPicker('split')
    let escLeaked = false
    const escSpy = (ev: KeyboardEvent) => { if (ev.key === 'Escape') escLeaked = true }
    window.addEventListener('keydown', escSpy)
    try {
      await actKey(q('input[aria-label="Search models"]', document.body), 'Escape')
      assert.ok(patched.length === 3 && q('.composer-model-popover', document.body) === null && !escLeaked)
      await waitForCondition(() => document.activeElement === splitTa)
      assert.ok(document.activeElement !== primaryTa)
    } finally { window.removeEventListener('keydown', escSpy) }

    await toggleModelPicker('split'); assert.ok(q('.composer-model-popover', document.body) !== null)
    await toggleModelPicker('split'); assert.ok(q('.composer-model-popover', document.body) === null)
    await waitForCondition(() => document.activeElement === splitTa)
  })

  test('Shift+Tab default, submit keys, ↑ queued-input recall / history fallback, and Esc layering', async () => {
    const patched: unknown[] = []
    const submitted: Array<Record<string, unknown>> = []
    const withdrawCalls: Array<{ id: number; subId: string | number }> = []
    conversationsApi.patch = (async (_id, b) => { patched.push(b); return makeConv({ ...b, model: b.model ?? undefined, thinkingLevel: b.thinkingLevel ?? undefined }) }) as typeof conversationsApi.patch
    conversationsApi.submitInput = (async (_id, p) => { submitted.push(p as unknown as Record<string, unknown>); return { status: 'accepted', submissionId: 1 } }) as typeof conversationsApi.submitInput
    conversationsApi.withdraw = (async (id, subId) => { withdrawCalls.push({ id, subId }); return { status: 'withdrawn' } }) as typeof conversationsApi.withdraw

    const conv = makeConv({ id: 7, status: 'working' })
    const store = makeTestStore({
      conversations: [conv], models: makeModels(),
      conversationDetails: { 7: { ...conv, entries: [{ id: 1, kind: 'helmx.input', data: { text: '历史提问', origin: 'human' } }] } },
      conversationLives: {
        7: {
          conversationId: 7, text: '正在输出', tools: [], updatedAt: 100,
          queuedInputs: [
            { id: 'q-1', submissionId: 21, text: '第一条排队', mode: 'followUp', origin: 'human', createdAt: 10 },
            { id: 'q-2', submissionId: 22, text: '最新人类插话', mode: 'steer', origin: 'human', createdAt: 20, attachments: [{ id: 'art-9', name: 'spec.md', mimeType: 'text/markdown', size: 128 }] },
            { id: 'q-t', submissionId: 24, text: '定时触发', mode: 'followUp', origin: 'trigger', createdAt: 30 },
          ],
        },
      },
      uiContributions: [{ pluginId: 'p1', surface: 'composer.completer', spec: { id: 'c1', label: '记忆', trigger: '@', source: { kind: 'doc', name: 'cat', itemsField: 'items' } } }],
      pluginDocs: { 'p1/cat': { items: [{ id: 'm1', label: '@记忆', insertText: '@记忆 ' }] } },
    })
    const composer = (conversation: ConversationSummary) => e(HostStoreProviders, { value: store }, e(Composer, { conversation, prefill: null }))
    const root = await mountDomRoot(composer(conv))
    mountedRoots.push(root)
    const host = root.host
    const ta = findVisibleComposerEditor(host)!

    assert.ok(!(await actKey(ta, 'Tab', { shiftKey: true })).defaultPrevented && patched.length === 0)
    await typeComposerText(ta, '待验证')
    await actKey(ta, 'Enter', { shiftKey: true }); await actKey(ta, 'Enter', { altKey: true })
    assert.equal(submitted.length, 0)
    await actKey(ta, 'Enter'); assert.equal(submitted.at(-1)?.whenBusy, 'steer')
    for (const mod of [{ ctrlKey: true }, { metaKey: true }]) {
      await typeComposerText(ta, '排队'); await actKey(ta, 'Enter', mod)
      assert.equal(submitted.at(-1)?.whenBusy, 'followUp')
    }

    // ↑ only recalls the newest direct human submission from a mixed queue.
    await actKey(ta, 'ArrowUp', { altKey: true })
    await typeComposerText(ta, '新草稿'); await actKey(ta, 'ArrowUp'); assert.equal(withdrawCalls.length, 0)
    await typeComposerText(ta, ''); await actKey(ta, 'ArrowUp'); await flushAct(1)
    assert.deepEqual(withdrawCalls, [{ id: 7, subId: 22 }])
    assert.ok(readComposerText(ta) === '最新人类插话' && host.textContent?.includes('spec.md') && q('.composer-edit-banner', host) === null)

    await actClick(q<HTMLButtonElement>('button[aria-label="Remove attachment spec.md"]', host))
    act(() => {
      store.updateLive((prev) => ({
        ...prev,
        conversationLives: { ...prev.conversationLives, 7: { conversationId: 7, text: '正在输出', tools: [], updatedAt: 101, queuedInputs: [{ id: 'q-3', submissionId: 23, text: 'agent 后台指令', mode: 'followUp', origin: 'agent', createdAt: 35 }] } },
      }))
    })
    await typeComposerText(ta, ''); await actKey(ta, 'ArrowUp'); await flushAct(1)
    assert.deepEqual(withdrawCalls, [{ id: 7, subId: 22 }])
    assert.equal(readComposerText(ta), '')

    // A trigger in the queue cannot send the editor back to older history.
    act(() => {
      store.updateLive((prev) => ({
        ...prev,
        conversationLives: { ...prev.conversationLives, 7: { conversationId: 7, text: '', tools: [], updatedAt: 102, queuedInputs: [{ id: 'q-t', submissionId: 31, text: '仅触发', mode: 'followUp', origin: 'trigger', createdAt: 40 }] } },
      }))
    })
    await actKey(ta, 'ArrowUp')
    assert.ok(readComposerText(ta) === '' && q('.composer-edit-banner', host) === null)
    await act(async () => store.updateLive(prev => ({ ...prev, conversationLives: {} })))
    await actKey(ta, 'ArrowUp')
    assert.ok(q('.composer-edit-banner', host) === null)
    await root.rerender(composer({ ...conv, status: 'done' }))
    let winEsc = 0
    const spy = (ev: KeyboardEvent) => { if (ev.key === 'Escape') winEsc++ }
    window.addEventListener('keydown', spy)
    try {
      await typeComposerText(ta, ''); await actKey(ta, 'ArrowUp')
      assert.ok(readComposerText(ta) === '历史提问' && q('.composer-edit-banner', host) !== null)
      await actKey(ta, 'Escape'); assert.ok(q('.composer-edit-banner', host) === null && readComposerText(ta) === '' && winEsc === 0)
      await typeComposerText(ta, '/'); assert.ok(q('.composer-popover', host) !== null)
      await actKey(ta, 'Escape'); assert.ok(q('.composer-popover', host) === null && winEsc === 0)
      await typeComposerText(ta, '@'); await flushAct(1); assert.ok(q('.composer-completion-popover', host) !== null)
      await actKey(ta, 'Escape'); assert.ok(q('.composer-completion-popover', host) === null && winEsc === 0)
      await typeComposerText(ta, ''); await actKey(ta, 'Escape'); assert.equal(winEsc, 1)
    } finally { window.removeEventListener('keydown', spy) }
  })

  test('静默审核时按钮与 Enter 都排队，↑ 只取可见的排队消息', async () => {
    const submitted: unknown[] = [], withdrawals: number[] = []
    conversationsApi.submitInput = async (_, input) => { submitted.push(input.whenBusy); return { status: 'accepted', submissionId: 3 } }
    conversationsApi.withdraw = (async (_, id) => { withdrawals.push(id); return { status: 'withdrawn' } }) as typeof conversationsApi.withdraw
    const conversation = makeConv({ status: 'working', quiet: true })
    const store = makeTestStore({ conversations: [conversation], models: makeModels(), conversationLives: { 1: {
      conversationId: 1, text: '', tools: [], updatedAt: 100, queuedInputs: [
        { id: 'h', submissionId: 1, text: '用户提问', mode: 'followUp', origin: 'human', createdAt: 1 },
        { id: 'a', submissionId: 2, text: '内部输入', mode: 'followUp', origin: 'agent', quiet: true, createdAt: 2 },
      ],
    } } })
    const host = await mountTree(e(HostStoreProviders, { value: store }, e(Composer, { conversation, prefill: null })))
    const editor = findVisibleComposerEditor(host)!
    assert.doesNotMatch(editor.placeholder, /steer/i)
    await actKey(editor, 'ArrowUp')
    assert.deepEqual(withdrawals, [1])
    assert.equal(readComposerText(editor), '用户提问')
    const queue = q('button.btn-primary', q('.composer-busy-actions', host)!)!
    assert.equal(queue.textContent, 'Queue send')
    await actClick(queue)
    await typeComposerText(editor, '下一条')
    await actKey(editor, 'Enter')
    assert.deepEqual(submitted, ['followUp', 'followUp'])
  })

  test('COMPOSER_DOCK_SLOT order & ComposerSendControls across mobile/desktop and en/zh-CN locales', async () => {
    setMobile(true)
    seedPluginClientModule('builtin:workflow', 'tray.tsx', { DockProbe: (p: ComposerScopeProps) => e('div', { className: 'dock-probe' }, `dock-conv:${p.conversation.id}:ctx:${usePluginContext().composer !== undefined}`) })
    const c12 = makeConv({ id: 12, status: 'working' })
    const html = renderToStaticMarkup(e(HostStoreProviders, {
      value: makeTestStore({
        conversations: [c12], pendingAsks: [makeAsk({ id: 'ask-1', conversationId: 12, title: '需要审批', kind: 'approval', inputSchema: { type: 'object', additionalProperties: false }, initialValues: {} })],
        uiContributions: [{ pluginId: 'builtin:workflow', surface: 'plugin.slot', spec: { id: 'active-tray', target: COMPOSER_DOCK_SLOT, client: { module: 'tray.tsx', export: 'DockProbe' } } }],
      }),
    }, e(Composer, { conversation: c12, prefill: null })))
    const [dockAt, askAt, exAt] = ['composer-dock-slot', 'ask-dock-stack', 'composer-extras'].map((s) => html.indexOf(s))
    assert.ok(dockAt! >= 0 && askAt! > dockAt! && (exAt! < 0 || dockAt! < exAt!) && /dock-conv:12:ctx:true/.test(html))

    for (const [locale, isMobile, stopLbl, steerLbl, steerTitle, queueRe, queueTitle] of [
      ['en', true, 'Stop the current execution', 'Steer', 'Inject at the next step boundary', /Queue send/, 'Handle after the current turn ends'],
      ['en', false, 'Stop the current execution', 'Steer', 'Inject at the next step boundary (Enter)', /Queue send/, 'Handle after the current turn ends (Ctrl+Enter)'],
      ['zh-CN', false, '停止当前执行', '插话', '当前步骤结束后发送（Enter）', /排队/, '当前回合结束后发送（Ctrl+Enter）'],
    ] as const) {
      setMobile(isMobile)
      const sent: Array<string | undefined> = []
      let aborted = 0
      const host = await mountTree(e(HelmxExternalStoreContext.Provider, { value: makeTestStore({ locale }) }, e(ComposerSendControls, {
        working: true, editingEntryId: null, sending: false, uploading: 0, envBlocker: { blocked: false, reason: null }, text: '测试指令',
        send: async (m) => { sent.push(m) }, abortTurn: async () => { aborted += 1 },
      })))
      const busy = q('.composer-busy-actions', host)!
      const [stopBtn, splitMain, trigger] = [q<HTMLButtonElement>('button.btn-send.composer-abort-button', busy)!, q<HTMLButtonElement>('.composer-split-send button.composer-split-main.composer-steer-action', busy)!, q<HTMLButtonElement>('.composer-split-send button.composer-split-trigger', busy)!]
      assert.deepEqual([qa('button', busy).length, stopBtn.getAttribute('aria-label'), splitMain.textContent?.trim(), splitMain.getAttribute('aria-label'), splitMain.getAttribute('title')], [3, stopLbl, steerLbl, steerLbl, steerTitle])
      await actClick(stopBtn); await actClick(splitMain)
      assert.deepEqual([aborted, sent], [1, ['steer']])

      await act(async () => { trigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })
      const menu = q('.composer-busy-dropdown-content', document.body)!
      const items = qa('[role="menuitem"]', menu)
      const qItem = q('.composer-queue-button', menu)!
      assert.ok(items.length === 2 && qa('[role="separator"]', menu).length === 0 && qItem === items[1]! && queueRe.test(qItem.textContent ?? '') && qItem.getAttribute('title') === queueTitle)
      assert.deepEqual([q('.helmx-kbd', items[0]!)?.textContent ?? null, q('.helmx-kbd', qItem)?.textContent ?? null], isMobile ? [null, null] : ['Enter', 'Ctrl+Enter'])
      await actClick(qItem); assert.deepEqual(sent, ['steer', 'followUp'])
      for (const m of mountedRoots.splice(0)) m.unmount()
    }

    setMobile(true)
    const zhIdle = await mountTree(e(HelmxExternalStoreContext.Provider, { value: makeTestStore({ locale: 'zh-CN' }) }, e(ComposerSendControls, {
      working: false, editingEntryId: null, sending: false, uploading: 0, envBlocker: { blocked: false, reason: null }, text: '你好', send: async () => {}, abortTurn: async () => {},
    })))
    assert.deepEqual([q('button.btn-send', zhIdle)!.getAttribute('title'), q('button.btn-send', zhIdle)!.getAttribute('aria-label')], ['发送', '发送'])
  })

  test('Standby pane model inheritance/Ctrl+L/completion/zh-CN & ModelPickerControl runtime filtering + refresh', async () => {
    assert.deepEqual([resolveStandbyEffectiveModel(undefined, undefined, 'magpie/auto/glm-5.3'), resolveStandbyEffectiveModel(undefined, 'p/m1', 'magpie/auto/glm-5.3'), resolveStandbyEffectiveModel('d/m2', 'p/m1', 'magpie/auto/glm-5.3')], ['magpie/auto/glm-5.3', 'p/m1', 'd/m2'])
    assert.deepEqual([resolveStandbyThinkingLevel(['off', 'high', 'max'], undefined, undefined, undefined, 'max'), resolveStandbyThinkingLevel(['off', 'high', 'max'], undefined, 'high', 'max', 'low'), resolveStandbyThinkingLevel(['off', 'high', 'max'], 'max', 'high', 'low', 'off')], ['max', 'high', 'max'])

    let [refreshPost, modelsRef] = [0, 0]
    await withFetchStub(async (input, init) => {
      const u = String(input)
      if (u === '/api/models/default') return jsonResponse(GLM53_DEFAULTS)
      if (u === '/api/models/refresh' && init?.method === 'POST') { refreshPost++; return jsonResponse({ errors: {}, models: [], providerCatalog: [], providers: [], aborted: false }) }
      if (u === '/api/models') { modelsRef++; return jsonResponse({ models: [] }) }
      return jsonResponse({})
    }, async () => {
      const store = makeTestStore({
        profiles: [{ id: 'assistant', name: '个人助理' }],
        skills: [{ id: 'review', name: '代码审查', references: [] }, { id: 'herdr-only', name: '终端工具', references: [], managedByPlugin: 'builtin:herdr' }],
        plugins: [makePlugin({ id: 'builtin:mentions', name: 'mentions' }), makePlugin({ id: 'builtin:herdr', name: 'herdr', enabled: false })],
        models: [GLM53], modelDefaults: GLM53_DEFAULTS,
        uiContributions: [{ pluginId: 'builtin:memory', surface: 'composer.completer', spec: { id: 'mem', label: '记忆', trigger: '@', source: { kind: 'doc', name: 'refs', itemsField: 'items' } } }],
        pluginDocs: { 'builtin:memory/refs': { items: [{ id: 'm-1', label: '@memory', insertText: '@memory ' }] } },
      })
      const host = await mountTree(e(HostStoreProviders, { value: store }, e(AgentStandbyPane, { profileId: 'assistant', isSplit: true })), 'split')
      await waitForCondition(() => /glm-5\.3/.test(q('button.composer-model-button', host)?.textContent ?? ''))
      assert.match(q('button.composer-model-button', host)!.textContent ?? '', /glm-5\.3.*· max/)

      const ta = findVisibleComposerEditor(host)!
      assert.ok(!(await actKey(ta, 'Tab', { shiftKey: true })).defaultPrevented && q('.composer-model-level', host)?.textContent === '· max')
      await toggleModelPicker('primary'); assert.ok(q('.composer-model-popover', document.body) === null)
      await toggleModelPicker('split')
      const pop = q('.composer-model-popover', document.body)!
      assert.ok(q('button.composer-model-refresh-btn', pop) !== null && document.activeElement === q('input[aria-label="Search models"]', pop))
      await toggleModelPicker('split'); assert.ok(q('.composer-model-popover', document.body) === null)

      await typeComposerText(ta, '/rev'); await flushMacrotask()
      assert.ok(/\/skill:review/.test(q('.composer-popover', host)!.textContent ?? '') && !/herdr-only/.test(q('.composer-popover', host)!.textContent ?? ''))
      await actKey(ta, 'Enter'); assert.equal(readComposerText(ta), '/skill:review ')
      await typeComposerText(ta, '/skill:review @mem'); await flushAct(1); await act(async () => { ta.blur(); ta.focus() })
      assert.match(q('.composer-completion-popover', host)?.textContent ?? '', /@memory/)
      await actKey(ta, 'Enter'); assert.equal(readComposerText(ta), '/skill:review @memory ')

      const zhHost = await mountTree(e(HostStoreProviders, { value: makeTestStore({ locale: 'zh-CN', profiles: [{ id: 'assistant', name: '个人助理' }], models: [{ ...GLM53, label: 'GLM 5.3' }], modelDefaults: GLM53_DEFAULTS }) }, e(AgentStandbyPane, { profileId: 'assistant' })))
      await waitForCondition(() => q('button.composer-model-button', zhHost)?.getAttribute('title')?.includes('magpie/auto/glm-5.3') === true)
      const zhTa = findVisibleComposerEditor(zhHost)!
      assert.equal(q('.pane-cwd-subtitle', zhHost)?.textContent, '发送首条消息后创建会话')
      const env = q('button.agent-standby-env-bar', zhHost)!
      assert.equal(env.getAttribute('aria-label'), '起始环境 · 本机 · 默认目录')
      assert.equal(env.title, '本机 · 默认目录')
      assert.deepEqual([zhTa.getAttribute('aria-label'), zhTa.placeholder, q('button.composer-model-button', zhHost)!.getAttribute('title'), q('button.btn-send', zhHost)!.getAttribute('aria-label'), q('button.btn-send', zhHost)!.getAttribute('title')], [
        '向 个人助理 输入首条消息', '描述任务，或用 Ctrl+V 粘贴附件', '当前模型：GLM 5.3 (magpie/auto/glm-5.3) · 思考 max (Ctrl+L)\n右键临时切换（Ctrl+Shift+L）', '发送', '发送 (Enter)；会话将在首次发送时创建',
      ])

      await actClick(q('button.composer-model-button', zhHost))
      const zhPicker = q('.composer-model-popover', document.body)!
      assert.equal(q('.composer-model-footer kbd', zhPicker)?.textContent, '↑↓ 模型 · ←→ 思考 · Enter 确认 · Shift 临时')
      await actKey(q('input', zhPicker), 'Escape')

      const pickerStore = makeTestStore({
        models: [
          { id: 'faux/enabled-model', provider: 'faux', modelId: 'enabled-model', available: true, thinkingLevels: ['off'] },
          { id: 'faux/disabled-model', provider: 'faux', modelId: 'disabled-model', available: true, disabled: true, thinkingLevels: ['off'] },
          { id: 'faux/unavailable-model', provider: 'faux', modelId: 'unavailable-model', available: false, thinkingLevels: ['off'] },
        ],
      })
      const pHost = await mountTree(
        <HostStoreProviders value={pickerStore}>
          <ModelPickerControl effectiveModel="faux/enabled-model" activeThinkingLevel="off" resetLabel="跟随默认" resetTitle="Restore defaults" buttonTitle="Switch model"
            onNotice={(title, level) => { pickerStore.actions.pushNotice({ type: 'notification', level, title }) }} onApply={() => {}} onResetDefault={() => {}} />
        </HostStoreProviders>,
      )
      await actClick(q<HTMLButtonElement>('button.composer-model-button', pHost))
      const mp = q('.composer-model-popover', document.body)!
      const labels = qa<HTMLButtonElement>('.composer-model-row-main', mp).map((el) => el.textContent ?? '')
      assert.ok(labels.some((t) => t.includes('enabled-model')) && !labels.some((t) => t.includes('disabled-model')) && !labels.some((t) => t.includes('unavailable-model')))
      await actClick(q<HTMLButtonElement>('button.composer-model-refresh-btn', mp))
      assert.equal(refreshPost, 1)
      await waitForCondition(() => modelsRef > 0)
      assert.equal(pickerStore.getNotices().some((n) => n.title === 'Model catalog refreshed'), true)
    })
  })
})
