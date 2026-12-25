import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { AskSpec } from '@helmx/protocol'
import type { HelmxLocale } from '@helmx/protocol/browser'
import type { HelmxStoreValue } from '../src/lib/types.js'
import {
  actClick,
  actKey,
  actType,
  buttonByText,
  ensureHappyDom,
  mockMatchMedia,
  mountDomRoot,
  settle,
  withMountedRoot,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { jsonOk, stubFetchJson, type FetchJsonStubHandle, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { deferred, makeAsk, makeConversation, makeTestStore } from './helpers/fixtures.js'

ensureHappyDom()
const { PaneShortcutContext, bindPaneShortcutScope } = await import('../src/lib/pane-shortcuts.js')
const { AskDock } = await import('../src/conversation/AskDock.js')
const { TraceRow } = await import('../src/conversation/TimelineRows.js')
const { ToolExpandedBody } = await import('../src/conversation/ToolExpandedBody.js')
const { TestStoreProvider } = await import('./helpers/host-store.js')
type HelmxExternalStore = import('../src/lib/helmx-store.js').HelmxExternalStore

const e = React.createElement
let mounted: MountedDomRoot | undefined
let fetchStub: FetchJsonStubHandle | undefined

const conversations = [
  makeConversation(1, { title: '会话 1', createdAt: 1, updatedAt: 1 }),
  makeConversation(11, { title: '会话 11', parentConversationId: 1, createdAt: 11, updatedAt: 11 }),
  makeConversation(111, { title: '会话 111', parentConversationId: 11, createdAt: 111, updatedAt: 111 }),
  makeConversation(9, { title: '会话 9', createdAt: 9, updatedAt: 9 }),
]
const ask = (id: string, conversationId: number, expectedStateSeq?: number): AskSpec =>
  makeAsk({ id, conversationId, title: `审批 ${id}`, kind: 'approval', inputSchema: { type: 'object', additionalProperties: false, properties: { word: { type: 'string', title: '词语' } }, required: ['word'] }, initialValues: {}, createdAt: conversationId * 100, ...(expectedStateSeq !== undefined ? { expectedStateSeq } : {}) })
const qAsk = (id: string, title: AskSpec['title'], schema: Pick<AskSpec, 'inputSchema' | 'initialValues'>, extra: Partial<AskSpec> = {}): AskSpec =>
  makeAsk({ id, conversationId: 1, kind: 'question', title, ...schema, createdAt: 100, ...extra })
const pendingAsks = [ask('ask-root', 1, 7), ask('ask-child', 11, 42), ask('ask-grand', 111), ask('ask-other', 9)]
const makeStore = (overrides: Partial<HelmxStoreValue> = {}): HelmxExternalStore =>
  makeTestStore({ conversations, pendingAsks, ...overrides, actionOverrides: { setActiveModal: () => {} } })

function installFetch(status = 200, gate?: Promise<void>): void {
  fetchStub?.restore()
  fetchStub = stubFetchJson([{ match: () => true, method: 'POST', respond: async () => { if (gate) await gate; return jsonOk({ ok: true }, status) } }], { fallback: [] })
}
const posts = () => (fetchStub?.calls ?? []).filter((c) => c.method === 'POST')

async function renderAskDock(store: HelmxExternalStore, conversationId: number, onFocusReturn?: () => void): Promise<void> {
  mounted?.unmount()
  mounted = await mountDomRoot(e(TestStoreProvider, { value: store }, e(AskDock, { conversationId, ...(onFocusReturn ? { onFocusReturn } : {}) })))
  await settle(10)
}
const cardTitles = () => [...document.querySelectorAll('.ask-dock-title')].map((n) => n.textContent ?? '')
const tabs = () => [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
const panels = () => [...document.querySelectorAll<HTMLElement>('[role="tabpanel"]')]
const cards = () => [...document.querySelectorAll<HTMLFormElement>('form.ask-dock')]
const activeCard = (): HTMLFormElement => {
  const card = cards().find((form) => !(form.closest('.ask-dock-panel') as HTMLElement | null)?.hidden)
  if (card === undefined) throw new Error('no visible ask card')
  return card
}
/** Radix roving focus moves focus in a deferred macrotask; keep that inside act and let it flush. */
const tabKey = (tab: HTMLElement, key: string): Promise<void> =>
  act(async () => { tab.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); await new Promise((resolve) => setTimeout(resolve, 5)) })
const choiceAsk = (id: string, conversationId = 1): AskSpec =>
  makeAsk({ id, conversationId, kind: 'question', title: `选择 ${id}`, inputSchema: { type: 'object', additionalProperties: false, properties: { pick: { type: 'string', oneOf: [{ const: 'a', title: 'A' }, { const: 'b', title: 'B' }], title: 'Pick' } }, required: ['pick'] }, initialValues: {}, createdAt: conversationId * 100 })
const sourceButtons = () => [...document.querySelectorAll<HTMLButtonElement>('.ask-dock-source-btn')]
const radiosIn = (scope: ParentNode = document) => [...scope.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
const boxesIn = (scope: ParentNode = document) => [...scope.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')]
const checkedOf = (els: HTMLButtonElement[]) => els.map((el) => el.getAttribute('aria-checked'))
const tabIndexesOf = (els: HTMLButtonElement[]) => els.map((el) => el.tabIndex)

describe('ask-dock', () => {
  afterEach(() => { mounted?.unmount(); mounted = undefined; fetchStub?.restore(); fetchStub = undefined; document.body.innerHTML = '' })

  test('a request link selects the specified card once, preserving other answers and rejecting stale or misdirected links', async () => {
    const { createPluginClientHostPort } = await import('../src/lib/plugin-client-host.js')
    const store = makeStore({ pendingAsks: [ask('child', 11), ask('parent', 1)] })
    const host = createPluginClientHostPort(store)
    await renderAskDock(store, 1)
    const title = () => activeCard().querySelector('.ask-dock-title')?.textContent
    assert.equal(title(), '审批 child')
    await actType(activeCard().querySelector<HTMLInputElement>('input.input'), 'keep this')
    await act(async () => host.openTarget('conversation:1', { askId: 'parent' }))
    assert.equal(title(), '审批 parent')
    assert.ok(!store.getNavSlice().requestedAsk)
    await actClick(tabs()[0])
    assert.equal(activeCard().querySelector<HTMLInputElement>('input.input')?.value, 'keep this')
    await act(async () => host.openTarget('conversation:1', { askId: 'parent' }))
    assert.equal(title(), '审批 parent')
    await act(async () => host.openTarget('conversation:11', { askId: 'parent' }))
    assert.equal(title(), '审批 parent')
    assert.match(store.getNotices().at(-1)!.title, /no longer pending/)
    await act(async () => store.updateLive(s => ({ ...s, pendingAsks: [ask('child', 11)] })))
    await act(async () => host.openTarget('conversation:1', { askId: 'parent' }))
    assert.ok(!store.getNavSlice().requestedAsk)
    assert.equal(title(), '审批 child')
    assert.equal(posts().length, 0)
  })

  test('descendant aggregation, source badges & drawer open, CAS answer/cancel, instance-unique labels, live removal & minimalist header', async () => {
    installFetch()
    const store = makeStore()
    await renderAskDock(store, 1)
    assert.deepEqual(cardTitles(), ['审批 ask-root', '审批 ask-child', '审批 ask-grand'])
    assert.equal(document.querySelectorAll('.ask-dock-header .helmx-status-light').length, 0)
    assert.deepEqual(sourceButtons().map((b) => b.textContent ?? '').sort(), ['From #11', 'From #111'])
    assert.ok((sourceButtons().find((b) => b.textContent === 'From #11')?.getAttribute('title') ?? '').includes('会话 11'))

    // Parallel requests render one visible card behind a pill tab strip (every card stays mounted for its own form state)
    assert.deepEqual([tabs().length, tabs().map((tab) => tab.getAttribute('aria-selected')), panels().map((p) => p.hidden)], [3, ['true', 'false', 'false'], [false, true, true]])
    assert.deepEqual(tabs().map((tab) => tab.textContent), ['审批 ask-root', '审批 ask-child#11', '审批 ask-grand#111'])
    assert.deepEqual(tabs().map((tab) => tab.getAttribute('aria-label')), ['Request 1 of 3: 审批 ask-root', 'Request 2 of 3: 审批 ask-child (from conversation #11)', 'Request 3 of 3: 审批 ask-grand (from conversation #111)'])
    assert.ok(panels().every((panel, i) => panel.getAttribute('aria-labelledby') === tabs()[i]!.id && tabs()[i]!.getAttribute('aria-controls') === panel.id))
    assert.equal(document.querySelector('.ask-dock-tabs')?.getAttribute('aria-label'), 'Pending requests')
    assert.ok(document.activeElement === activeCard().querySelector('input.input'))

    // ArrowRight on the tab strip selects and focuses the next request (Radix defers the focus to a macrotask); a click switches too
    await tabKey(tabs()[0]!, 'ArrowRight')
    assert.deepEqual([tabs()[1]!.getAttribute('aria-selected'), activeCard().querySelector('.ask-dock-title')?.textContent, document.activeElement], ['true', '审批 ask-child', tabs()[1]])
    await tabKey(tabs()[1]!, 'ArrowLeft')
    assert.ok(document.activeElement === tabs()[0] && activeCard().querySelector('.ask-dock-title')?.textContent === '审批 ask-root')
    await actClick(tabs()[1])

    // Source badge opens child conversation drawer
    await actClick(sourceButtons().find((b) => b.textContent === 'From #11'))
    assert.deepEqual(store.getRightStage().tabs, [{ kind: 'conversation', conversationId: 11 }])

    // Descendant submit carries CAS expectedStateSeq; grandchild cancel hits /cancel
    await actType(cards()[1]!.querySelector<HTMLInputElement>('input.input'), 'yes')
    await actClick(buttonByText(cards()[1]!, 'Submit'))
    await settle(10)
    assert.deepEqual([posts()[0]?.url, posts()[0]?.json], ['/api/asks/ask-child/answer', { answers: { word: 'yes' }, expectedStateSeq: 42 }])

    await actClick(tabs()[2])
    await actClick(buttonByText(cards()[2]!, /^Cancel$/))
    await settle(10)
    assert.equal(posts()[1]?.url, '/api/asks/ask-grand/cancel')

    // Card disappears when leaving pending state; the request the user was viewing stays active
    await mounted!.rerender(e(TestStoreProvider, { value: makeStore({ pendingAsks: pendingAsks.filter((a) => a.id !== 'ask-child') }) }, e(AskDock, { conversationId: 1 })))
    await settle(10)
    assert.deepEqual([cardTitles(), tabs().map((tab) => tab.getAttribute('aria-selected')), activeCard().querySelector('.ask-dock-title')?.textContent], [['审批 ask-root', '审批 ask-grand'], ['false', 'true'], '审批 ask-grand'])

    // Leaf conversation shows only own ask; minimalist header hides ownerPluginId/seq/meta chrome
    await renderAskDock(makeStore(), 111)
    assert.deepEqual(cardTitles(), ['审批 ask-grand'])
    await renderAskDock(makeStore({ pendingAsks: [{ ...ask('ask-meta', 1, 7), ownerPluginId: 'builtin:triggers' }] }), 1)
    const header = document.querySelector<HTMLElement>('.ask-dock-header')!
    assert.ok(!header.textContent?.includes('seq') && !header.textContent?.includes('builtin:triggers') && !header.querySelector('.badge-warn') && !header.querySelector('.ask-dock-meta-btn'))

    // Shared ask mounted in ancestor & child drawer keeps unique label htmlFor/input id
    const sharedStore = makeStore({ pendingAsks: [ask('shared-ask', 11, 42)] })
    await renderAskDock(sharedStore, 1)
    await mounted!.rerender(e(TestStoreProvider, { value: sharedStore }, e(React.Fragment, null, e(AskDock, { conversationId: 1 }), e(AskDock, { conversationId: 11 }))))
    const inputs = [...document.querySelectorAll<HTMLInputElement>('.ask-dock input')]
    assert.equal(inputs.length, 2)
    assert.notEqual(inputs[0]!.id, inputs[1]!.id)
    for (const card of document.querySelectorAll('.ask-dock')) assert.equal(card.querySelector('label')?.htmlFor, card.querySelector('input')?.id)
  })

  test('duplicate visible Ask Docks only accept window shortcuts in the focused pane', async () => {
    const ask = choiceAsk('shared-keyboard')
    const store = makeStore({ pendingAsks: [ask] })
    const pane = (paneId?: string) => e('div', { 'data-helmx-panel': 'primary', 'data-pane-id': paneId },
      e(PaneShortcutContext.Provider, { value: paneId }, e(AskDock, { conversationId: 1 })))
    const target = { kind: 'conversation', conversationId: 1 } as const
    const unbind = bindPaneShortcutScope(store, { id: 'float:ask', target, close: () => {} })
    try {
      await withMountedRoot(e(TestStoreProvider, { value: store }, pane(), pane('group:ask'), pane('float:ask')), async () => {
        assert.equal(cards().length, 3)
        assert.ok(document.activeElement === radiosIn(cards()[2])[0])
        act(() => (document.activeElement as HTMLElement).blur())
        await tabKey(document.body, '2')
        assert.deepEqual(cards().map((form) => checkedOf(radiosIn(form))), [
          ['false', 'false'], ['false', 'false'], ['false', 'true'],
        ])
        unbind()
        const unbindNext = bindPaneShortcutScope(store, { id: 'group:ask', target, close: () => {} })
        try {
          act(() => (document.activeElement as HTMLElement).blur())
          await tabKey(document.body, '1')
          assert.deepEqual(cards().map((form) => checkedOf(radiosIn(form))), [
            ['false', 'false'], ['true', 'false'], ['false', 'true'],
          ])
        } finally {
          unbindNext()
        }
      })
    } finally {
      unbind()
    }
  })

  test('i18n live switching (en <-> zh-CN) for static copy & bilingual LocalizedText AskSpec, plus 409 CAS conflict guidance', async () => {
    installFetch()
    const bilingualAsk = makeAsk({
      id: 'ask-plan-i18n', ownerPluginId: 'builtin:plan',
      title: { en: 'Plan Approval v1: Refactor Auth', 'zh-CN': '计划审批 v1：Refactor Auth' },
      description: { en: 'English summary', 'zh-CN': '中文方案摘要' },
      kind: 'approval',
      inputSchema: { type: 'object', additionalProperties: false, properties: {
        feedback: { type: 'string', 'x-helmx': { title: { en: 'Feedback (optional)', 'zh-CN': '补充意见（可选）' } } },
      } },
      decisions: [
        { value: 'approve', label: { en: 'Approve & keep current context', 'zh-CN': '批准并保留当前上下文' }, validateAnswers: true },
        { value: 'revise', label: { en: 'Request revisions', 'zh-CN': '要求修订方案' }, validateAnswers: false },
      ],
      createdAt: 300,
    })
    let committedLocale: HelmxLocale = 'zh-CN'
    function Harness(): React.JSX.Element {
      const [locale, setLocale] = React.useState<HelmxLocale>('zh-CN')
      committedLocale = locale
      const store = React.useMemo(() => makeStore({ locale, setLocale, pendingAsks: [bilingualAsk, ask('ask-child', 11, 42)] }), [locale])
      return e(TestStoreProvider, { value: store }, e(AskDock, { conversationId: 1 }), e('button', { type: 'button', onClick: () => setLocale(locale === 'zh-CN' ? 'en' : 'zh-CN') }, 'toggle-locale'))
    }
    await withMountedRoot(e(Harness), async ({ host }) => {
      assert.equal(host.querySelector('.ask-dock-title')?.textContent, '计划审批 v1：Refactor Auth')
      assert.equal(host.querySelector('.ask-dock-desc')?.textContent, '中文方案摘要')
      assert.ok(sourceButtons().some((b) => b.textContent === '来自 #11'))
      assert.deepEqual([host.querySelector('.ask-dock-tabs')?.getAttribute('aria-label'), host.querySelector<HTMLButtonElement>('.ask-dock-tab')?.getAttribute('aria-label'), host.querySelector<HTMLButtonElement>('.ask-dock-tab-source')?.textContent, host.querySelector<HTMLButtonElement>('.ask-dock-collapse-btn')?.getAttribute('aria-label')], ['待处理请求', '请求 1/2：计划审批 v1：Refactor Auth', '#11', '收起卡片'])
      assert.equal(host.querySelector<HTMLInputElement>('input.input')?.placeholder, '补充意见（可选）')
      assert.ok(buttonByText(host, '批准并保留当前上下文'))
      await actType(host.querySelector<HTMLInputElement>('input.input'), 'Keep the metrics')
      await actClick(buttonByText(host, /^toggle-locale$/))
      assert.deepEqual([committedLocale, host.querySelector('.ask-dock-title')?.textContent, host.querySelector('.ask-dock-desc')?.textContent, host.querySelector<HTMLInputElement>('input.input')?.placeholder], [
        'en', 'Plan Approval v1: Refactor Auth', 'English summary', 'Feedback (optional)',
      ])
      await actClick(buttonByText(host, 'Approve & keep current context'))
      assert.deepEqual(posts().at(-1)?.json, { decision: 'approve', answers: { feedback: 'Keep the metrics' } })
      assert.deepEqual([host.querySelector('.ask-dock-tabs')?.getAttribute('aria-label'), host.querySelector<HTMLButtonElement>('.ask-dock-tab')?.getAttribute('aria-label'), host.querySelector<HTMLButtonElement>('.ask-dock-collapse-btn')?.getAttribute('aria-label')], ['Pending requests', 'Request 1 of 2: Plan Approval v1: Refactor Auth', 'Collapse card'])
    })

    // data-ask-count & 409 ask_state_conflict localized error guidance
    fetchStub?.restore()
    fetchStub = stubFetchJson([{ match: '/api/asks/ask-root/answer', method: 'POST', respond: () => jsonOk({ error: { code: 'ask_state_conflict', message: 'stale seq' } }, 409) }], { fallback: [] })
    await renderAskDock(makeStore({ locale: 'zh-CN' }), 1)
    assert.equal(document.querySelector('.ask-dock-stack')?.getAttribute('data-ask-count'), '3')
    const first = document.querySelectorAll('.ask-dock')[0]!
    await actType(first.querySelector<HTMLInputElement>('input.input'), 'ok')
    await actClick(first.querySelector('.ask-dock-submit-btn'))
    await settle(10)
    const callout = first.querySelector('.callout.callout-error')?.textContent ?? ''
    assert.ok(callout.includes('stale seq') && callout.includes('审批状态已变更或在别处处理'))
    assert.deepEqual([first.querySelector<HTMLButtonElement>('.ask-dock-submit-btn')?.disabled, first.querySelector<HTMLButtonElement>('.ask-dock-cancel-btn')?.disabled], [true, false])
  })

  test('a superseded submission surfaces the outcome after the pending card disappears', async () => {
    const reply = deferred<void>()
    const store = makeStore({ locale: 'zh-CN', pendingAsks: [pendingAsks[0]!] })
    fetchStub = stubFetchJson([{ match: '/api/asks/ask-root/answer', method: 'POST', respond: async () => {
      await reply.promise
      return jsonOk({ error: { code: 'ask_state_conflict', message: 'Stale state', details: { status: 'superseded' } } }, 409)
    } }], { fallback: [] })
    await renderAskDock(store, 1)
    await actType(activeCard().querySelector<HTMLInputElement>('input.input'), 'an answer')
    await actClick(activeCard().querySelector('.ask-dock-submit-btn'))
    assert.equal(posts().length, 1)
    await act(async () => { store.updateLive((snapshot) => ({ ...snapshot, pendingAsks: [] })) })
    assert.equal(cards().length, 0)
    await act(async () => { reply.resolve(); await settle(10) })
    assert.ok(store.getSnapshot().notices.some((notice) => notice.title === '请求已失效，本次答复未生效。'))
  })

  test('shared SchemaForm keeps native defaults and user input through field errors, and refusal skips required values', async () => {
    fetchStub = stubFetchJson([{
      match: '/api/asks/schema/answer', method: 'POST', respond: (call: RecordedFetchCall) => {
        const request = call.json as { decision: string; answers: { count?: number } }
        return request.decision === 'launch' && request.answers.count === 2
          ? jsonOk({ error: { code: 'validation_error', message: 'Count is outside the allowed set', details: { errors: [{ instancePath: '/count', message: 'Use an odd number' }] } } }, 400)
          : jsonOk({ ok: true })
      },
    }], { fallback: [] })
    const schema = makeAsk({
      id: 'schema', title: 'Settings', initialValues: { enabled: false, metadata: { region: 'west' } },
      inputSchema: { type: 'object', additionalProperties: false, required: ['count'], properties: {
        count: { type: 'integer', title: 'Count', minimum: 1, multipleOf: 3 },
        feedback: { type: 'string', title: 'Feedback' },
        enabled: { type: 'boolean', title: 'Enabled', default: false },
        metadata: { type: 'object', title: 'Metadata', additionalProperties: false, properties: { region: { type: 'string', title: 'Region', default: 'west' } } },
      } },
      decisions: [{ value: 'launch', label: 'Launch', validateAnswers: true }, { value: 'decline', label: 'Decline', validateAnswers: false }],
    })
    await renderAskDock(makeStore({ pendingAsks: [schema] }), 1)
    const card = activeCard()
    await actClick(buttonByText(card, 'Decline'))
    assert.deepEqual(posts().at(-1)?.json, { decision: 'decline', answers: { enabled: false, metadata: { region: 'west' } } })
    const count = card.querySelector<HTMLInputElement>('input[aria-label="Count"]')!
    await actType(count, '0')
    await actType(card.querySelector<HTMLInputElement>('input[aria-label="Feedback"]'), 'Revise the proposal')
    await actClick(buttonByText(card, 'Decline'))
    assert.deepEqual(posts().at(-1)?.json, { decision: 'decline', answers: { feedback: 'Revise the proposal', enabled: false, metadata: { region: 'west' } } })
    await actType(card.querySelector<HTMLInputElement>('input[aria-label="Feedback"]'), '')
    await actType(count, '2')
    await actClick(buttonByText(card, 'Launch'))
    await settle(10)
    assert.equal(count.value, '2')
    assert.match(card.textContent ?? '', /Use an odd number/)
    await actType(count, '3')
    await actClick(buttonByText(card, 'Launch'))
    assert.deepEqual(posts().at(-1)?.json, { decision: 'launch', answers: { count: 3, feedback: '', enabled: false, metadata: { region: 'west' } } })
  })

  test('simple approval accepts explicit empty strings and choices with a custom response', async () => {
    installFetch()
    const spec = makeAsk({ id: 'simple', inputSchema: { type: 'object', additionalProperties: false, required: ['empty', 'choice'], properties: {
      empty: { type: 'string', title: 'Empty', maxLength: 0 },
      choice: { type: 'string', title: 'Choice', anyOf: [{ const: 'preset' }, { type: 'string', pattern: '\\S' }] },
    } }, initialValues: { empty: '' }, decisions: [{ value: 'confirm', label: 'Confirm choice', validateAnswers: true }] })
    await renderAskDock(makeStore({ pendingAsks: [spec] }), 1)
    const card = activeCard()
    await actClick(card.querySelector('.ask-dock-choice-btn--custom'))
    await actType(card.querySelector<HTMLInputElement>('.ask-dock-choice-custom input'), 'Proposed by the user')
    await actClick(buttonByText(card, 'Confirm choice'))
    assert.deepEqual(posts().at(-1)?.json, { decision: 'confirm', answers: { empty: '', choice: 'Proposed by the user' } })
  })

  test('mobile schema form opens in a shared sheet and preserves the draft when closed', async () => {
    installFetch()
    const mobile = mockMatchMedia((query) => query.includes('max-width'))
    try {
      const spec = makeAsk({ id: 'mobile-form', title: 'Node settings', inputSchema: {
        type: 'object', additionalProperties: false, properties: { count: { type: 'integer', title: 'Count' } },
      }, initialValues: { count: 2 }, decisions: [{ value: 'apply', label: 'Apply settings', validateAnswers: true }] })
      await renderAskDock(makeStore({ pendingAsks: [spec] }), 1)
      assert.ok(activeCard().querySelector('input') === null)
      await actClick(buttonByText(activeCard(), 'Open form'))
      const sheet = () => document.querySelector<HTMLElement>('.helmx-mobile-sheet')!
      assert.ok(sheet())
      await actType(sheet().querySelector<HTMLInputElement>('input[aria-label="Count"]'), '7')
      await actClick(sheet().querySelector<HTMLButtonElement>('button[aria-label="Close"]'))
      assert.ok(sheet() === null)
      await actClick(buttonByText(activeCard(), 'Open form'))
      assert.equal(sheet().querySelector<HTMLInputElement>('input[aria-label="Count"]')?.value, '7')
      await actClick(buttonByText(sheet(), 'Apply settings'))
      assert.deepEqual(posts().at(-1)?.json, { decision: 'apply', answers: { count: 7 } })
    } finally { mobile.restore() }
  })

  test('JSON mode round-trips open and conditional values, a JSON widget accepts any wrapped value, and an empty request confirms', async () => {
    installFetch()
    const open = makeAsk({ id: 'open', inputSchema: { type: 'object' }, initialValues: { arbitrary: [false, null, { name: '' }] } })
    await renderAskDock(makeStore({ pendingAsks: [open] }), 1)
    const json = activeCard().querySelector<HTMLTextAreaElement>('textarea')!
    assert.deepEqual(JSON.parse(json.value), open.initialValues)
    await actType(json, '[1, 2]')
    await actClick(buttonByText(activeCard(), 'Submit'))
    assert.equal(posts().length, 0)
    assert.match(activeCard().textContent ?? '', /Enter a valid JSON object/)
    await actType(json, '{"changed": [null, false]}')
    await actClick(buttonByText(activeCard(), 'Submit'))
    assert.deepEqual(posts().at(-1)?.json, { answers: { changed: [null, false] } })

    const wrapped = makeAsk({ id: 'wrapped', inputSchema: { type: 'object', additionalProperties: false,
      properties: { args: { title: 'Arguments', 'x-helmx': { widget: 'json' } } } }, initialValues: { args: [1, false] } })
    await renderAskDock(makeStore({ pendingAsks: [wrapped] }), 1)
    assert.equal(activeCard().querySelector('textarea')?.getAttribute('aria-label'), 'Arguments')
    await actClick(buttonByText(activeCard(), 'Submit'))
    assert.deepEqual(posts().at(-1)?.json, { answers: { args: [1, false] } })

    const empty = makeAsk({ id: 'empty', inputSchema: { type: 'object', additionalProperties: false },
      decisions: [{ value: 'confirm', label: 'Confirm', validateAnswers: true }] })
    await renderAskDock(makeStore({ pendingAsks: [empty] }), 1)
    assert.ok(activeCard().querySelector('textarea, input') === null)
    await actClick(buttonByText(activeCard(), 'Confirm'))
    assert.deepEqual(posts().at(-1)?.json, { decision: 'confirm', answers: {} })
  })

  test('rich fields: terminalSnapshot + 1-click confirm, fenced snapshot strip, choice + model picker + thinkingLevelField reset & select auto-focus', async () => {
    installFetch()
    await renderAskDock(makeStore({
      pendingAsks: [
        makeAsk({ id: 'ask-ctx', title: 'Run shell?', description: 'Before rm -rf build/', context: { terminalSnapshot: '$ ls -la\nbuild/' }, kind: 'approval', inputSchema: { type: 'object', additionalProperties: false, properties: { approve: { type: 'boolean', title: 'Decision' } }, required: ['approve'] }, initialValues: {}, expectedStateSeq: 19, createdAt: 100 } as Partial<AskSpec>),
        makeAsk({ id: 'ask-fence', title: 'Review output', description: 'Summary line before fence\n\n```text\nline-1\nline-2\n```', kind: 'approval', inputSchema: { type: 'object', additionalProperties: false, properties: { note: { type: 'string', title: 'Note' } }, required: ['note'] }, initialValues: {}, createdAt: 200 }),
      ],
    }), 1)
    const [ctxCard, fenceCard] = [...document.querySelectorAll<HTMLFormElement>('form.ask-dock')]
    const grp = ctxCard!.querySelector('.ask-dock-field')!
    assert.equal(grp.getAttribute('role'), 'group')
    assert.equal(ctxCard!.querySelector(`#${CSS.escape(grp.getAttribute('aria-labelledby')!)}`)?.textContent, 'Decision')
    assert.equal([...ctxCard!.querySelectorAll('.ask-dock-actions button')].filter((b) => b.textContent?.includes('Submit')).length, 0)
    await actClick(buttonByText(ctxCard!.querySelector('.ask-dock-confirm-actions')!, 'Approve'))
    await settle(10)
    assert.deepEqual([posts()[0]!.url, posts()[0]!.json], ['/api/asks/ask-ctx/answer', { answers: { approve: true }, expectedStateSeq: 19 }])

    await actClick(tabs()[1])
    assert.ok(activeCard() === fenceCard)
    assert.equal(fenceCard!.querySelector('.ask-dock-desc')?.textContent, 'Summary line before fence')
    const snapBtn = fenceCard!.querySelector<HTMLButtonElement>('.ask-dock-snapshot-btn')!
    await actClick(snapBtn)
    const snapPre = fenceCard!.querySelector<HTMLElement>('.ask-dock-snapshot-pre')!
    assert.deepEqual([snapBtn.getAttribute('aria-expanded'), snapPre.tabIndex, snapPre.querySelector('code')?.textContent], ['true', 0, 'line-1\nline-2'])
    await actType(fenceCard!.querySelector<HTMLInputElement>('input.input'), 'looks good')
    await act(async () => { fenceCard!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    await settle(10)
    assert.deepEqual([posts()[1]!.url, posts()[1]!.json], ['/api/asks/ask-fence/answer', { answers: { note: 'looks good' } }])

    // Choice + model picker + thinkingLevelField atomic update & reset
    installFetch()
    const richStore = makeStore({
      pendingAsks: [makeAsk({
        id: 'ask-rich', title: 'Clarify Execution', hint: 'Reply directly in composer to skip.',
        kind: 'approval', inputSchema: { type: 'object', additionalProperties: false, properties: { strategy: { type: 'string', oneOf: [{ const: 'handoff', title: 'Fresh context', description: 'Clears noise.' }, { const: 'same', title: 'Same session', description: 'Continues.' }], title: 'Strategy' }, executionModel: { type: 'string', format: 'model', title: 'Execution Model', 'x-helmx': { thinkingLevelField: 'executionThinkingLevel' } }, secondaryModel: { type: 'string', format: 'model', title: 'Fallback Model' }, executionThinkingLevel: { type: 'string' } }, required: ['strategy'] }, initialValues: { strategy: 'handoff', executionModel: 'openai/gpt-5' },
        createdAt: 100,
      })],
      models: [{ id: 'openai/gpt-5', provider: 'openai', modelId: 'gpt-5', label: 'GPT-5', available: true, contextWindow: 200_000, thinkingLevels: ['off', 'low', 'medium', 'high'] }],
    })
    await renderAskDock(richStore, 1)
    assert.deepEqual(checkedOf(radiosIn()), ['true', 'false'])
    assert.equal(document.querySelector('.ask-dock-hint')?.textContent, 'Reply directly in composer to skip.')
    await actClick(radiosIn()[1])
    const modelBtn = document.querySelector<HTMLButtonElement>('button.composer-model-button')!
    assert.equal(modelBtn.textContent?.trim(), 'GPT-5')
    assert.equal(modelBtn.title, 'GPT-5 (openai/gpt-5)')
    await actClick(modelBtn)
    const chips = [...document.querySelectorAll<HTMLButtonElement>('.composer-model-level-chip')]
    assert.deepEqual(chips.map((c) => c.textContent?.trim()), ['off', 'low', 'medium', 'high'])
    await actClick(chips.find((c) => c.textContent?.trim() === 'high'))
    await actClick(document.querySelector<HTMLButtonElement>('button[type="submit"]'))
    assert.deepEqual(posts()[0]?.json, { answers: { strategy: 'same', executionModel: 'openai/gpt-5', executionThinkingLevel: 'high' } })

    await actClick(modelBtn)
    await actClick(document.querySelector<HTMLButtonElement>('.composer-model-popover .composer-model-reset'))
    assert.match(modelBtn.textContent ?? '', /Keep current/)
    await actClick(document.querySelector<HTMLButtonElement>('button[type="submit"]'))
    assert.deepEqual(posts()[1]?.json, { answers: { strategy: 'same', executionModel: '', executionThinkingLevel: '' } })

    // Select-field AskCard auto-focuses .helmx-select-trigger
    await renderAskDock(makeStore({ pendingAsks: [makeAsk({ id: 'ask-sel', kind: 'approval', title: 'Region', inputSchema: { type: 'object', additionalProperties: false, properties: { region: { type: 'string', enum: ['us', 'eu'], title: 'Region' } }, required: ['region'] }, initialValues: {} })] }), 1)
    assert.ok(document.activeElement === document.querySelector('.ask-dock .helmx-select-trigger'))
  })

  test('roving tabIndex radiogroup, disabled-while-submitting, minimalist question 1-click, multi-select Other+IME, digits 1-9, and Other arrows/Esc', async () => {
    // 1. WAI-ARIA roving tabIndex + Arrow/Home/End + Alt+Arrow ignore
    installFetch()
    await renderAskDock(makeStore({ pendingAsks: [makeAsk({ id: 'ask-kbd', title: 'Mode', kind: 'approval', inputSchema: { type: 'object', additionalProperties: false, properties: { mode: { type: 'string', oneOf: [{ const: 'alpha', title: 'Alpha' }, { const: 'beta', title: 'Beta' }, { const: 'gamma', title: 'Gamma' }], title: 'Mode' } }, required: ['mode'] }, initialValues: {} })] }), 1)
    const radios = radiosIn(document.querySelector('[role="radiogroup"]')!)
    assert.deepEqual([tabIndexesOf(radios), checkedOf(radios)], [[0, -1, -1], ['false', 'false', 'false']])
    radios[0]!.focus()
    for (const [from, key, to, tabs] of [
      [0, 'ArrowDown', 1, [-1, 0, -1]], [1, 'ArrowRight', 2, [-1, -1, 0]], [2, 'ArrowDown', 0, [0, -1, -1]],
      [0, 'ArrowUp', 2, [-1, -1, 0]], [2, 'ArrowLeft', 1, [-1, 0, -1]], [1, 'Home', 0, [0, -1, -1]], [0, 'End', 2, [-1, -1, 0]],
    ] as Array<[number, string, number, number[]]>) {
      assert.equal((await actKey(radios[from], key)).defaultPrevented, true)
      assert.ok(document.activeElement === radios[to])
      assert.deepEqual(tabIndexesOf(radios), tabs)
    }
    assert.equal((await actKey(radios[2], 'ArrowLeft', { altKey: true })).defaultPrevented, false)
    await actClick(document.querySelector<HTMLButtonElement>('button[type="submit"]'))
    assert.deepEqual(posts()[0]?.json, { answers: { mode: 'gamma' } })

    // 2. Preselected defaultValue tabIndex=0 & ignores arrows while disabled during submit
    const gate = deferred<void>()
    installFetch(200, gate.promise)
    await renderAskDock(makeStore({ pendingAsks: [makeAsk({ id: 'ask-def', title: 'Target', kind: 'approval', inputSchema: { type: 'object', additionalProperties: false, properties: { target: { type: 'string', oneOf: [{ const: 'first', title: 'First' }, { const: 'second', title: 'Second' }], title: 'Target' } }, required: ['target'] }, initialValues: { target: 'second' } })] }), 1)
    const defRadios = radiosIn()
    assert.deepEqual([tabIndexesOf(defRadios), checkedOf(defRadios)], [[-1, 0], ['false', 'true']])
    await actClick(document.querySelector<HTMLButtonElement>('button[type="submit"]'))
    assert.equal(defRadios[1]?.disabled, true)
    assert.equal((await actKey(defRadios[1], 'ArrowUp')).defaultPrevented, false)
    gate.resolve(); await settle(10)

    // 3. Minimalist question card: promotes generic single-question label & submits immediately on click / Enter
    installFetch()
    await renderAskDock(makeStore({ pendingAsks: [qAsk('ask-q', { en: 'Clarifying Questions', 'zh-CN': '问题确认' }, { inputSchema: { type: 'object', additionalProperties: false, properties: { framework: { type: 'string', oneOf: [{ const: 'react', title: 'React', 'x-helmx': { recommended: true } }, { const: 'vue', title: 'Vue' }], title: 'Which framework?' } }, required: ['framework'] }, initialValues: {} }, { ownerPluginId: 'core:ask_user' })] }), 1)
    const qCard = document.querySelector<HTMLFormElement>('form.ask-dock')!
    assert.ok(qCard.classList.contains('ask-dock--question') && qCard.querySelectorAll('.ask-dock-choice-radio').length === 0 && qCard.querySelector('.ask-dock-title')?.textContent === 'Which framework?')
    assert.deepEqual([...qCard.querySelectorAll('.ask-dock-choice-key')].map((x) => x.textContent), ['1', '2'])
    assert.match(qCard.querySelector('.ask-dock-choice-badge')?.textContent ?? '', /Recommended/)
    await actKey(radiosIn(qCard)[0], 'ArrowDown')
    assert.equal(posts().length, 0)
    await actKey(radiosIn(qCard)[1], 'Enter')
    assert.deepEqual(posts()[0]?.json, { answers: { framework: 'vue' } })

    // 4. Multi-select role=checkbox, arrow nav without toggling, Other custom input + IME Enter guard -> string[]
    installFetch()
    await renderAskDock(makeStore({ pendingAsks: [qAsk('ask-multi', 'Capabilities', { inputSchema: { type: 'object', additionalProperties: false, properties: { features: { type: 'array', items: { type: 'string', anyOf: [{ const: 'auth', title: 'Auth' }, { const: 'db', title: 'DB' }, { type: 'string', pattern: '\\S' }] }, uniqueItems: true, minItems: 1, title: 'Features', 'x-helmx': { placeholder: 'Add custom...' } } }, required: ['features'] }, initialValues: {} })] }), 1)
    const boxes = boxesIn()
    assert.deepEqual([boxes.length, tabIndexesOf(boxes)], [3, [0, -1, -1]])
    await actKey(boxes[0], 'ArrowDown')
    assert.ok(document.activeElement === boxes[1] && boxes[1]!.getAttribute('aria-checked') === 'false')
    await actClick(boxes[0]); await actClick(boxes[1]); await actClick(boxes[2])
    const customIn = document.querySelector<HTMLInputElement>('.ask-dock-choice-custom input.input')!
    assert.ok(document.activeElement === customIn && customIn.placeholder === 'Add custom...')
    await actType(customIn, 'audit-log')
    assert.equal((await actKey(customIn, 'Enter', { isComposing: true })).defaultPrevented, true)
    assert.equal(posts().length, 0)
    await actClick(document.querySelector<HTMLButtonElement>('button[type="submit"]'))
    assert.deepEqual(posts()[0]?.json, { answers: { features: ['auth', 'db', 'audit-log'] } })

    // 5. Digit shortcuts 1-9, Other clears preset, Esc returns to Other button, ArrowUp/Down escapes Other smoothly
    installFetch()
    await renderAskDock(makeStore({ pendingAsks: [qAsk('ask-other', 'Runtime', { inputSchema: { type: 'object', additionalProperties: false, properties: { runtime: { type: 'string', anyOf: [{ const: 'vite', title: 'Vite' }, { const: 'esbuild', title: 'esbuild' }, { type: 'string', pattern: '\\S' }], title: 'Runtime' } }, required: ['runtime'] }, initialValues: { runtime: 'vite' } })] }), 1)
    const oCard = document.querySelector<HTMLFormElement>('form.ask-dock')!
    const oRadios = radiosIn(oCard)
    await actKey(oRadios[0], '3')
    assert.deepEqual([oRadios[0]?.getAttribute('aria-checked'), oRadios[2]?.getAttribute('aria-checked'), oCard.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled], ['false', 'true', true])
    const oIn = oCard.querySelector<HTMLInputElement>('.ask-dock-choice-custom input.input')!
    assert.ok(document.activeElement === oIn)
    await actKey(oIn, '1') // digit inside input does not steal selection
    assert.equal(oRadios[0]?.getAttribute('aria-checked'), 'false')
    await actKey(oIn, 'Escape'); assert.ok(document.activeElement === oRadios[2])

    await actKey(oRadios[0], '3')
    await actKey(oCard.querySelector<HTMLInputElement>('.ask-dock-choice-custom input.input')!, 'ArrowUp')
    assert.ok(document.activeElement === oRadios[1] && !oCard.querySelector('.ask-dock-choice-custom'))

    await actKey(oRadios[1], '3')
    const oIn2 = oCard.querySelector<HTMLInputElement>('.ask-dock-choice-custom input.input')!
    await actType(oIn2, 'rolldown')
    await actKey(oIn2, 'ArrowUp')
    assert.ok(document.activeElement === oRadios[2])
    const retained = oCard.querySelector<HTMLInputElement>('.ask-dock-choice-custom input.input')!
    assert.equal(retained.value, 'rolldown')
    retained.focus()
    await actKey(retained, 'ArrowDown')
    assert.ok(document.activeElement === oRadios[0] && oRadios[0]?.getAttribute('aria-checked') === 'true')
    await actKey(oRadios[0], '3')
    const oIn3 = oCard.querySelector<HTMLInputElement>('.ask-dock-choice-custom input.input')!
    await actType(oIn3, 'bun'); await actKey(oIn3, 'Enter')
    assert.deepEqual(posts()[0]?.json, { answers: { runtime: 'bun' } })
  })

  test('multi-question stepper (click auto-advance, Prev/Next, pure keyboard digits/Enter/PgUp/PgDn/ArrowLeft/ArrowRight)', async () => {
    installFetch()
    const wizardAsk = qAsk('ask-wiz', 'Service Wizard', { inputSchema: { type: 'object', additionalProperties: false, properties: { transport: { type: 'string', oneOf: [{ const: 'http', title: 'HTTP' }, { const: 'grpc', title: 'gRPC' }], title: 'Transport' }, addons: { type: 'array', items: { type: 'string', oneOf: [{ const: 'metrics', title: 'Metrics' }, { const: 'tracing', title: 'Tracing' }] }, uniqueItems: true, minItems: 1, title: 'Add-ons' }, notes: { type: 'string', title: 'Notes', 'x-helmx': { placeholder: 'Optional notes', widget: 'textarea' } } }, required: ['transport', 'addons'] }, initialValues: {} })
    await renderAskDock(makeStore({ pendingAsks: [wizardAsk] }), 1)
    const card = document.querySelector<HTMLFormElement>('form.ask-dock')!
    const counter = () => card.querySelector('.ask-dock-step-counter')?.textContent?.trim()
    const panels = [...card.querySelectorAll<HTMLElement>('.ask-dock-step-panel')]
    assert.deepEqual([counter(), panels.map((p) => p.hidden)], ['1 / 3', [false, true, true]])

    await actKey(radiosIn(panels[0]!)[0], 'ArrowDown'); assert.equal(counter(), '1 / 3')
    await actClick(radiosIn(panels[0]!)[0]); assert.equal(counter(), '2 / 3')
    await actClick(boxesIn(panels[1]!)[0]); await actClick(boxesIn(panels[1]!)[1])
    await actClick(card.querySelector('.ask-dock-step-nav-btn[aria-label="Previous"]')); assert.equal(counter(), '1 / 3')
    await actClick(card.querySelector('.ask-dock-step-nav-btn[aria-label="Next"]')); assert.equal(counter(), '2 / 3')
    await actClick(card.querySelector('.ask-dock-step-nav-btn[aria-label="Next"]')); assert.equal(counter(), '3 / 3')
    await actType(panels[2]!.querySelector<HTMLTextAreaElement>('textarea.textarea')!, 'canary first')
    await actClick(card.querySelector<HTMLButtonElement>('button[type="submit"]'))
    assert.deepEqual(posts()[0]?.json, { answers: { transport: 'http', addons: ['metrics', 'tracing'], notes: 'canary first' } })

    // Pure keyboard flow: digit advance, Enter on multi-select, Esc->card, PageUp/PageDown, ArrowLeft/ArrowRight
    installFetch()
    const kbdWiz = qAsk('ask-wiz-2', 'Kbd Wiz', { inputSchema: { type: 'object', additionalProperties: false, properties: { framework: { type: 'string', oneOf: [{ const: 'react', title: 'React' }, { const: 'vue', title: 'Vue' }], title: 'Framework' }, addons: { type: 'array', items: { type: 'string', oneOf: [{ const: 'lint', title: 'Lint' }, { const: 'test', title: 'Tests' }] }, uniqueItems: true, minItems: 1, title: 'Add-ons' }, extra: { type: 'string', title: 'Extra' } }, required: ['framework', 'addons'] }, initialValues: {} })
    await renderAskDock(makeStore({ pendingAsks: [kbdWiz] }), 1)
    const c2 = document.querySelector<HTMLFormElement>('form.ask-dock')!
    const p2 = [...c2.querySelectorAll<HTMLElement>('.ask-dock-step-panel')]
    const ctr2 = () => c2.querySelector('.ask-dock-step-counter')?.textContent?.trim()
    await actKey(radiosIn(p2[0]!)[0], 'ArrowRight'); assert.equal(ctr2(), '2 / 3')
    await actKey(boxesIn(p2[1]!)[0], 'ArrowLeft'); assert.equal(ctr2(), '1 / 3')
    await actKey(radiosIn(p2[0]!)[0], '2'); assert.equal(ctr2(), '2 / 3')
    const s2b = boxesIn(p2[1]!)
    assert.ok(document.activeElement === s2b[0])
    await actKey(s2b[0], 'ArrowDown'); await actClick(s2b[1]); await actKey(s2b[1], 'Enter')
    assert.equal(ctr2(), '3 / 3')
    const s3in = p2[2]!.querySelector<HTMLInputElement>('input.input')!
    assert.ok(document.activeElement === s3in)
    await actKey(s3in, 'Escape'); assert.ok(document.activeElement === c2)
    await actKey(c2, 'PageUp'); assert.equal(ctr2(), '2 / 3')
    await actKey(c2, 'PageDown'); assert.equal(ctr2(), '3 / 3')
    await actType(s3in, 'strict mode'); await actKey(s3in, 'Enter')
    assert.deepEqual(posts()[0]?.json, { answers: { framework: 'vue', addons: ['test'], extra: 'strict mode' } })
  })

  test('auto-focus rules, window keyboard yielding, confirm Ask kbd, Esc-to-Skip/Cancel, stacked focus handoff, dirty bridge & ask_user TraceRow', async () => {
    installFetch()
    const baseAsk = qAsk('ask-af-1', 'AutoFocus', { inputSchema: { type: 'object', additionalProperties: false, properties: { pick: { type: 'string', oneOf: [{ const: 'a', title: 'A' }, { const: 'b', title: 'B' }], title: 'Pick' } }, required: ['pick'] }, initialValues: {} })
    document.body.focus()
    await renderAskDock(makeStore({ pendingAsks: [baseAsk] }), 1)
    assert.ok(document.activeElement === radiosIn()[0])

    for (const [id, tag, cls, val, steals] of [
      ['af-2', 'textarea', 'helmx-md-source-textarea', '', true],
      ['af-3', 'textarea', 'helmx-md-source-textarea', 'User is typing', false],
      ['af-4', 'div', 'ProseMirror helmx-md-prosemirror', '<p><br></p>', true],
      ['af-5', 'div', 'ProseMirror helmx-md-prosemirror', '<p>User typing</p>', false],
    ] as const) {
      const el = document.createElement(tag)
      el.className = cls
      el.setAttribute('data-composer-draft-managed', 'true')
      if (tag === 'textarea') (el as HTMLTextAreaElement).value = val
      else { el.setAttribute('contenteditable', 'true'); el.tabIndex = 0; el.innerHTML = val }
      document.body.appendChild(el); el.focus()
      await renderAskDock(makeStore({ pendingAsks: [{ ...baseAsk, id }] }), 1)
      assert.ok(document.activeElement === (steals ? radiosIn()[0] : el))
      el.remove()
    }

    // Window-level kbd yields to timeline-scroll / activeModal / split focus, operates from body
    const winStore = makeStore({ pendingAsks: [qAsk('ask-win', 'Win', { inputSchema: { type: 'object', additionalProperties: false, properties: { env: { type: 'string', oneOf: [{ const: 'dev', title: 'Dev' }, { const: 'prod', title: 'Prod' }], title: 'Env' } }, required: ['env'] }, initialValues: {} })] })
    await renderAskDock(winStore, 1)
    const scroll = document.createElement('div'); scroll.className = 'timeline-scroll'; scroll.tabIndex = 0; document.body.appendChild(scroll); scroll.focus()
    for (const k of ['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', '2']) assert.equal((await actKey(scroll, k)).defaultPrevented, false)
    scroll.blur(); scroll.remove()
    const nav = winStore as unknown as { patchNav: (p: Record<string, unknown>) => void }
    await act(async () => nav.patchNav({ activeModal: { kind: 'shortcuts' } }))
    await actKey(window, '2'); assert.equal(radiosIn()[1]?.getAttribute('aria-checked'), 'false')
    await act(async () => nav.patchNav({ activeModal: null, rightStage: { tabs: [{ kind: 'conversation', conversationId: 9 }], activeKey: 'c:9', mru: ['c:9'] }, focusedPanel: 'split' }))
    await actKey(window, '2'); assert.equal(radiosIn()[1]?.getAttribute('aria-checked'), 'false')
    await act(async () => nav.patchNav({ focusedPanel: 'primary', rightStage: { tabs: [], activeKey: '', mru: [] } }))
    await actKey(window, 'ArrowDown'); assert.ok(document.activeElement === radiosIn()[0])
    radiosIn()[0]!.blur(); await actKey(window, '2'); await actKey(window, 'Enter')
    assert.deepEqual(posts()[0]?.json, { answers: { env: 'prod' } })

    // Confirm Ask kbd (ArrowDown / ArrowLeft / ArrowRight / 1-2) + Esc to Skip/Cancel + IME 229 guard
    installFetch()
    await renderAskDock(makeStore({ pendingAsks: [makeAsk({ id: 'ask-cnf', kind: 'approval', title: 'Confirm', inputSchema: { type: 'object', additionalProperties: false, properties: { approved: { type: 'boolean', title: 'Allow' } }, required: ['approved'] }, initialValues: {} })] }), 1)
    const cBtns = [...document.querySelectorAll<HTMLButtonElement>('.ask-dock-confirm-actions button')]
    assert.ok(document.activeElement === cBtns[0])
    cBtns[0]!.blur(); await actKey(window, 'ArrowDown'); assert.ok(document.activeElement === cBtns[0])
    await actKey(cBtns[0], 'ArrowLeft'); assert.ok(document.activeElement === cBtns[1])
    await actKey(cBtns[1], 'ArrowRight'); assert.ok(document.activeElement === cBtns[0])
    cBtns[0]!.blur(); await actKey(window, '2'); assert.ok(document.activeElement === cBtns[1] && posts().length === 0)
    await actClick(cBtns[1]); assert.deepEqual(posts()[0]?.json, { answers: { approved: false } })

    installFetch()
    await renderAskDock(makeStore({ pendingAsks: [makeAsk({ id: 'ask-esc', conversationId: 11, kind: 'approval', title: 'Run', description: 'Check\n```sh\nls\n```', inputSchema: { type: 'object', additionalProperties: false, properties: { note: { type: 'string', title: 'Note' } } }, initialValues: {} })] }), 1)
    const cancelBtn = document.querySelector<HTMLButtonElement>('.ask-dock-actions-left > button')!
    const textIn = document.querySelector<HTMLInputElement>('.ask-dock-field input')!
    textIn.focus(); await actKey(textIn, 'Enter', { keyCode: 229 }); assert.equal(posts().length, 0)
    const srcBtn = document.querySelector<HTMLButtonElement>('.ask-dock-source-btn')!
    srcBtn.focus(); await actKey(srcBtn, 'Escape'); assert.ok(document.activeElement === cancelBtn)
    assert.equal((await actKey(cancelBtn, 'Escape')).defaultPrevented, false)
    await actClick(cancelBtn); assert.equal(posts()[0]?.url, '/api/asks/ask-esc/cancel')

    // Stacked focus handoff -> second Ask -> onFocusReturn after last Ask
    installFetch()
    const [a1, a2] = ['q1', 'q2'].map((id) => qAsk(id, id, { inputSchema: { type: 'object', additionalProperties: false, properties: { p: { type: 'string', oneOf: [{ const: 'a', title: 'A' }, { const: 'b', title: 'B' }], title: 'P' } }, required: ['p'] }, initialValues: {} })) as [AskSpec, AskSpec]
    let focusReturns = 0
    const stackStore = makeStore({ pendingAsks: [a1, a2] })
    await renderAskDock(stackStore, 1, () => { focusReturns++ })
    await actClick(radiosIn(document.querySelectorAll('form.ask-dock')[0]!)[0]); await settle(10)
    assert.equal(focusReturns, 0)
    await act(async () => stackStore.updateLive((p) => ({ ...p, pendingAsks: [a2] }))); await settle(10)
    assert.ok(document.activeElement === radiosIn()[0])
    await actClick(radiosIn()[1]); await settle(10)
    assert.equal(focusReturns, 1)

    // Dirty state bridge
    const { getComposerDirtySummary } = await import('../src/conversation/conversation-stores.js')
    await renderAskDock(makeStore({ pendingAsks: [qAsk('ask-dirty', 'Note', { inputSchema: { type: 'object', additionalProperties: false, properties: { note: { type: 'string', title: 'Note' } }, required: ['note'] }, initialValues: {} })] }), 1)
    const dIn = document.querySelector<HTMLInputElement>('.ask-dock-field input')!
    await actType(dIn, 'halfway'); await act(async () => dIn.blur())
    assert.deepEqual(getComposerDirtySummary(), { anyDirty: true, conversationIds: [1], hasUnscopedDirty: false })
    await actType(dIn, ''); assert.equal(getComposerDirtySummary().anyDirty, false)

    // ask_user TraceRow & ToolExpandedBody chronological outcomes
    const askTool = (key: string, callId: string, extra: Record<string, unknown>) => ({ key, toolName: 'ask_user', callId, status: 'done' as const, isError: false, ...extra })
    await withMountedRoot(e(TestStoreProvider, { value: makeStore() }, e('div', null,
      e(TraceRow, { conversationId: 1, tool: askTool('t1', 'c1', { status: 'running', input: { questions: [{ id: 'db', question: 'Pick engine' }] } }) }),
      e(TraceRow, { conversationId: 1, tool: askTool('t2', 'c2', { presentationMeta: { title: 'Clarifying Questions', questionCount: 1, outcome: 'answered', items: [{ id: 'db', question: 'Engine?', answer: 'sqlite (SQLite)' }] } }) }),
      e(TraceRow, { conversationId: 1, tool: askTool('t3', 'c3', { presentationMeta: { title: 'Optional Note', questionCount: 1, outcome: 'cancelled' } }) }),
      e(TraceRow, { conversationId: 1, tool: askTool('t4', 'c4', { presentationMeta: { title: 'Old Prompt', questionCount: 1, outcome: 'superseded' } }) }),
      e(ToolExpandedBody, { conversationId: 1, tool: askTool('t5', 'c5', { presentationMeta: { title: 'Database Choice', questionCount: 1, outcome: 'answered', items: [{ id: 'db', question: 'Engine?', answer: 'sqlite (SQLite)' }] } }) }),
    )), async ({ host }) => {
      const rows = [...host.querySelectorAll<HTMLButtonElement>('button.helmx-timeline-row-body')]
      assert.match(rows[0]!.textContent ?? '', /Question.*Pick engine.*Awaiting reply/)
      assert.match(rows[1]!.textContent ?? '', /Engine\? → sqlite \(SQLite\).*Replied/)
      await actClick(rows[1])
      const body = document.querySelector('.helmx-timeline-detail .trace-expanded-body')!
      assert.ok(body.querySelector('.ask-user-tool-head') === null && body.querySelector('.trace-raw-toggle') === null)
      assert.match(body.querySelector('.ask-user-tool-items')?.textContent ?? '', /Engine\?.*sqlite \(SQLite\)/)
      assert.match(rows[2]!.textContent ?? '', /Optional Note.*Skipped/)
      assert.match(rows[3]!.textContent ?? '', /Old Prompt.*Superseded/)
      assert.match(host.querySelector('.ask-user-tool-head')?.textContent ?? '', /Database Choice.*1 question.*Answered/)
    })
  })

  test('parallel cards keep their own answers, conflict lock and focus across switching; a folded card yields shortcuts and never sends a request', async () => {
    installFetch()
    await renderAskDock(makeStore({ pendingAsks: [choiceAsk('ask-root'), ask('ask-child', 11, 42), ask('ask-grand', 111)] }), 1)
    // Answer the first card, type into the second, then come back: both keep their state
    await actKey(radiosIn(activeCard())[0], 'ArrowDown')
    await actClick(tabs()[1])
    await actType(activeCard().querySelector<HTMLInputElement>('input.input'), 'half typed')
    await act(async () => tabs()[0]!.focus())
    await actClick(tabs()[0])
    assert.deepEqual(radiosIn(activeCard()).map((r) => r.getAttribute('aria-checked')), ['false', 'true'])
    // Switching to a card never steals focus from the tab strip (no auto-focus into its form)
    assert.ok(document.activeElement === tabs()[0])
    await actClick(tabs()[1])
    assert.equal(activeCard().querySelector<HTMLInputElement>('input.input')!.value, 'half typed')

    // Folded from inside a filled text form: focus moves to the fold button and every keyboard path is inert
    // (digits/arrows must not touch hidden answers, Mod+Enter must not submit asks.answer); Enter/Space stay free to re-open.
    const textFoldBtn = activeCard().querySelector<HTMLButtonElement>('.ask-dock-collapse-btn')!
    await act(async () => activeCard().querySelector<HTMLInputElement>('input.input')!.focus())
    await actClick(textFoldBtn)
    assert.ok(document.activeElement === textFoldBtn)
    for (const [key, mods] of [['1', {}], ['ArrowDown', {}], ['Enter', { ctrlKey: true }], ['Enter', { metaKey: true }]] as Array<[string, KeyboardEventInit]>) {
      const ev = await actKey(textFoldBtn, key, mods)
      if (key === 'Enter') assert.equal(ev.defaultPrevented, false)
    }
    assert.equal(posts().length, 0)
    await actClick(textFoldBtn)
    assert.equal(activeCard().querySelector<HTMLInputElement>('input.input')!.value, 'half typed')

    // A CAS conflict locks only its own card; the lock survives switching away and back
    fetchStub?.restore()
    fetchStub = stubFetchJson([{ match: '/api/asks/ask-child/answer', method: 'POST', respond: () => jsonOk({ error: { code: 'ask_state_conflict', message: 'stale seq' } }, 409) }], { fallback: [] })
    await actClick(activeCard().querySelector('.ask-dock-submit-btn')); await settle(10)
    assert.equal(activeCard().querySelector<HTMLButtonElement>('.ask-dock-submit-btn')!.disabled, true)
    await actClick(tabs()[2]); await actClick(tabs()[0])
    assert.equal(activeCard().querySelector<HTMLButtonElement>('.ask-dock-submit-btn')!.disabled, false)
    await actClick(tabs()[1])
    assert.deepEqual([activeCard().querySelector<HTMLInputElement>('input.input')!.value, activeCard().querySelector<HTMLButtonElement>('.ask-dock-submit-btn')!.disabled, (activeCard().querySelector('.callout-error')?.textContent ?? '').includes('stale seq')], ['half typed', true, true])

    // Fold: UI-only, the request stays pending, focus leaves the hidden body, window digits no longer act on the hidden form
    installFetch()
    await actClick(tabs()[0])
    const stack = document.querySelector<HTMLElement>('.ask-dock-stack')!
    const foldBtn = activeCard().querySelector<HTMLButtonElement>('.ask-dock-collapse-btn')!
    assert.deepEqual([foldBtn.getAttribute('aria-expanded'), foldBtn.getAttribute('aria-label'), foldBtn.title], ['true', 'Collapse card', 'Collapse to read the context above; the request stays pending'])
    radiosIn(activeCard())[0]!.focus()
    await actClick(foldBtn)
    assert.deepEqual([stack.getAttribute('data-collapsed'), activeCard().getAttribute('data-collapsed'), activeCard().querySelector('.ask-dock-body'), activeCard().querySelector('.ask-dock-actions'), document.activeElement], ['true', 'true', null, null, foldBtn])
    assert.deepEqual([foldBtn.getAttribute('aria-expanded'), foldBtn.getAttribute('aria-label'), activeCard().querySelector('.ask-dock-title')?.textContent], ['false', 'Expand card', '选择 ask-root'])
    // Window digits must not change the hidden form state while folded (verified after expanding)
    document.body.focus()
    await actKey(window, '1')
    // The form path is inert as well: digits on the focused fold button leave the hidden choice untouched
    await actKey(foldBtn, '2'); await actKey(foldBtn, 'ArrowUp'); await actKey(foldBtn, 'Enter', { ctrlKey: true })
    assert.equal(posts().length, 0)
    // Switching tabs while folded shows the other header only (children keep their source badge)
    await actClick(tabs()[1])
    assert.deepEqual([activeCard().getAttribute('data-collapsed'), activeCard().querySelector('.ask-dock-body'), sourceButtons().some((b) => b.textContent === 'From #11'), stack.getAttribute('data-collapsed')], ['true', null, true, 'true'])
    assert.equal(posts().length, 0)

    // Expand restores the form with its answers; Cancel stays distinct from Stop (dismiss only)
    await actClick(tabs()[0])
    const expandBtn = activeCard().querySelector<HTMLButtonElement>('.ask-dock-collapse-btn')!
    await actClick(expandBtn)
    assert.deepEqual([stack.getAttribute('data-collapsed'), activeCard().querySelector('.ask-dock-body') !== null, activeCard().querySelector('.ask-dock-actions') !== null, expandBtn.getAttribute('aria-expanded')], [null, true, true, 'true'])
    assert.deepEqual(radiosIn(activeCard()).map((r) => r.getAttribute('aria-checked')), ['false', 'true'])
    document.body.focus()
    await actKey(window, '1')
    assert.deepEqual(radiosIn(activeCard()).map((r) => r.getAttribute('aria-checked')), ['true', 'false'])
    assert.match(activeCard().querySelector<HTMLButtonElement>('.ask-dock-cancel-btn')!.title, /continues without an answer/)
    await actClick(tabs()[1])
    assert.match(activeCard().querySelector<HTMLButtonElement>('.ask-dock-cancel-btn')!.title, /not stopped/)

    // Folded again, then a new request arrives: the dock re-opens so fresh input is seen
    await actClick(tabs()[0])
    await actClick(activeCard().querySelector('.ask-dock-collapse-btn'))
    assert.equal(stack.getAttribute('data-collapsed'), 'true')
    await mounted!.rerender(e(TestStoreProvider, { value: makeStore({ pendingAsks: [choiceAsk('ask-root'), ask('ask-child', 11, 42), ask('ask-grand', 111), ask('ask-late', 111)] }) }, e(AskDock, { conversationId: 1 })))
    await settle(10)
    assert.deepEqual([stack.getAttribute('data-collapsed'), tabs().length, activeCard().querySelector('.ask-dock-body') !== null], [null, 4, true])
  })

  test('a tab strip removed by a remote settlement hands focus to the remaining card (fold button on coarse pointers); later selected cards never replay it; external focus is left alone', async () => {
    installFetch()
    const [a, b] = [ask('ask-a', 1), ask('ask-b', 11, 42)]
    // Fine pointer: focus goes to the remaining card's first control.
    const fine = makeStore({ pendingAsks: [a, b] })
    await renderAskDock(fine, 1)
    await act(async () => tabs()[0]!.focus())
    assert.ok(document.activeElement === tabs()[0] && tabs()[0]!.getAttribute('aria-selected') === 'true')
    await act(async () => fine.updateLive((p) => ({ ...p, pendingAsks: [a] }))); await settle(10)
    assert.deepEqual([tabs().length, activeCard().querySelector('.ask-dock-title')?.textContent, document.activeElement], [0, '审批 ask-a', activeCard().querySelector('input.input')])
    assert.equal(posts().length, 0)
    // Continuation: a new request restores the strip; selecting it by keyboard or pointer must not replay the hand-off that
    // was bound to ask-a (its request counter is history for every other card).
    const c = ask('ask-c', 111)
    await act(async () => fine.updateLive((p) => ({ ...p, pendingAsks: [a, c] }))); await settle(10)
    assert.equal(tabs().length, 2)
    await act(async () => tabs()[0]!.focus())
    await tabKey(tabs()[0]!, 'ArrowRight')
    assert.deepEqual([activeCard().querySelector('.ask-dock-title')?.textContent, document.activeElement], ['审批 ask-c', tabs()[1]])
    await tabKey(tabs()[1]!, 'ArrowLeft')
    assert.ok(document.activeElement === tabs()[0] && activeCard().querySelector('.ask-dock-title')?.textContent === '审批 ask-a')
    await actClick(tabs()[1])
    assert.ok(activeCard().querySelector('.ask-dock-title')?.textContent === '审批 ask-c' && tabs().includes(document.activeElement as HTMLButtonElement) && !activeCard().contains(document.activeElement))

    // Coarse pointer: the fold button takes focus so no soft keyboard opens; a later selected card still never replays it.
    const coarse = mockMatchMedia((query) => query.includes('coarse'))
    try {
      const touch = makeStore({ pendingAsks: [a, b] })
      await renderAskDock(touch, 1)
      await act(async () => tabs()[1]!.focus())
      await act(async () => touch.updateLive((p) => ({ ...p, pendingAsks: [b] }))); await settle(10)
      assert.ok(tabs().length === 0 && document.activeElement === activeCard().querySelector('.ask-dock-collapse-btn') && activeCard().querySelector('.ask-dock-title')?.textContent === '审批 ask-b')
      const d = ask('ask-d', 111)
      await act(async () => touch.updateLive((p) => ({ ...p, pendingAsks: [b, d] }))); await settle(10)
      await act(async () => tabs()[0]!.focus())
      await tabKey(tabs()[0]!, 'ArrowRight')
      assert.deepEqual([activeCard().querySelector('.ask-dock-title')?.textContent, document.activeElement], ['审批 ask-d', tabs()[1]])
    } finally {
      coarse.restore()
    }

    // Focus that lives outside the strip is never stolen.
    const outside = makeStore({ pendingAsks: [a, b] })
    await renderAskDock(outside, 1)
    const external = Object.assign(document.createElement('button'), { type: 'button', className: 'external-probe' }, {})
    document.body.appendChild(external)
    try {
      await act(async () => external.focus())
      await act(async () => outside.updateLive((p) => ({ ...p, pendingAsks: [b] }))); await settle(10)
      assert.deepEqual([tabs().length, document.activeElement], [0, external])
    } finally {
      external.remove()
    }
  })
})
