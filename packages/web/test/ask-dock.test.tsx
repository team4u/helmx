import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { AskSpec } from '@helmx/protocol'
type AskField = NonNullable<AskSpec['fields']>[number]
import type { HelmxLocale } from '@helmx/protocol/browser'
import type { ActiveModal, HelmxStoreValue } from '../src/lib/types.js'
import {
  actClick,
  actKey,
  actType,
  buttonByText,
  ensureHappyDom,
  mountDomRoot,
  settle,
  withMountedRoot,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { jsonOk, stubFetchJson, type FetchJsonStubHandle } from './helpers/fetch-stub.js'
import { deferred, makeAsk, makeConversation, makeTestStore } from './helpers/fixtures.js'

/**
 * AskDock descendant-approval aggregation, rich field/i18n/keyboard navigation,
 * focus management, dirty-bridge, and ask_user TraceRow regressions.
 */
ensureHappyDom()
const { AskDock } = await import('../src/conversation/AskDock.js')
const { TraceRow } = await import('../src/conversation/TimelineRows.js')
const { ToolExpandedBody } = await import('../src/conversation/ToolExpandedBody.js')
const { TestStoreProvider } = await import('./helpers/host-store.js')
type HelmxExternalStore = import('../src/lib/helmx-store.js').HelmxExternalStore

const e = React.createElement
let mounted: MountedDomRoot | undefined
let fetchStub: FetchJsonStubHandle | undefined

// Ancestry: 1 <- 11 <- 111 (two levels); 9 is an unrelated root conversation.
const conversations = [
  makeConversation(1, { title: '会话 1', createdAt: 1, updatedAt: 1 }),
  makeConversation(11, { title: '会话 11', parentConversationId: 1, createdAt: 11, updatedAt: 11 }),
  makeConversation(111, { title: '会话 111', parentConversationId: 11, createdAt: 111, updatedAt: 111 }),
  makeConversation(9, { title: '会话 9', createdAt: 9, updatedAt: 9 }),
]

const ask = (id: string, conversationId: number, expectedStateSeq?: number): AskSpec =>
  makeAsk({
    id,
    conversationId,
    title: `审批 ${id}`,
    fields: [{ name: 'word', label: '词语', type: 'text', required: true }],
    createdAt: conversationId * 100,
    ...(expectedStateSeq !== undefined ? { expectedStateSeq } : {}),
  })

const qAsk = (id: string, title: AskSpec['title'], fields: AskField[], extra: Partial<AskSpec> = {}): AskSpec =>
  makeAsk({ id, conversationId: 1, kind: 'question', title, fields, createdAt: 100, ...extra })

const pendingAsks = [ask('ask-root', 1, 7), ask('ask-child', 11, 42), ask('ask-grand', 111), ask('ask-other', 9)]

function makeStore(overrides: Partial<HelmxStoreValue> = {}): HelmxExternalStore {
  const store = makeTestStore({ conversations, pendingAsks, ...overrides })
  ;(store.actions as unknown as { setActiveModal: (m: ActiveModal) => void }).setActiveModal = () => {}
  return store
}

function installFetch(status = 200, gate?: Promise<void>): void {
  fetchStub?.restore()
  fetchStub = stubFetchJson(
    [
      {
        match: () => true,
        method: 'POST',
        respond: async () => {
          if (gate !== undefined) await gate
          return jsonOk({ ok: true }, status)
        },
      },
    ],
    { fallback: [] },
  )
}

const posts = () => (fetchStub?.calls ?? []).filter((c) => c.method === 'POST')

async function renderAskDock(
  store: HelmxExternalStore,
  conversationId: number,
  onFocusReturn?: () => void,
): Promise<void> {
  mounted?.unmount()
  mounted = await mountDomRoot(
    e(
      TestStoreProvider,
      { value: store },
      e(AskDock, { conversationId, ...(onFocusReturn !== undefined ? { onFocusReturn } : {}) }),
    ),
  )
  await settle(10)
}

const cardTitles = () => [...document.querySelectorAll('.ask-dock-title')].map((n) => n.textContent ?? '')
const sourceButtons = () => [...document.querySelectorAll<HTMLButtonElement>('.ask-dock-source-btn')]
const radiosIn = (scope: ParentNode = document) => [...scope.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
const boxesIn = (scope: ParentNode = document) => [...scope.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')]
const checkedOf = (els: HTMLButtonElement[]) => els.map((el) => el.getAttribute('aria-checked'))
const tabIndexesOf = (els: HTMLButtonElement[]) => els.map((el) => el.tabIndex)

function reset(): void {
  mounted?.unmount()
  mounted = undefined
  fetchStub?.restore()
  fetchStub = undefined
  document.body.innerHTML = ''
}

describe('ask-dock', () => {
  afterEach(reset)

  test('AskDock aggregates pending asks of the current conversation and all descendants; unrelated ones never show', async () => {
    installFetch()
    await renderAskDock(makeStore(), 1)
    assert.deepEqual(cardTitles(), ['审批 ask-root', '审批 ask-child', '审批 ask-grand'])
    assert.equal(cardTitles().includes('审批 ask-other'), false)
    assert.equal(document.querySelectorAll('.ask-dock-header .helmx-status-light').length, 0)
    await renderAskDock(makeStore(), 111)
    assert.deepEqual(cardTitles(), ['审批 ask-grand'])
  })

  test('descendant asks carry a source badge; the current conversation own card carries none', async () => {
    installFetch()
    await renderAskDock(makeStore(), 1)
    assert.deepEqual(sourceButtons().map((b) => b.textContent ?? '').sort(), ['From #11', 'From #111'])
    const titled = sourceButtons().find((b) => b.textContent === 'From #11')
    assert.ok(titled)
    assert.equal((titled.getAttribute('title') ?? '').includes('会话 11'), true)
  })

  test('minimalist header omits ownerPluginId, seq, and metadata info popover chrome', async () => {
    installFetch()
    await renderAskDock(
      makeStore({ pendingAsks: [{ ...ask('ask-meta', 1, 7), ownerPluginId: 'builtin:triggers' }] }),
      1,
    )
    const header = document.querySelector<HTMLElement>('.ask-dock-header')
    assert.ok(header !== null)
    assert.equal((header.textContent ?? '').includes('seq'), false)
    assert.equal((header.textContent ?? '').includes('builtin:triggers'), false)
    assert.ok(header.querySelector('.badge-warn') === null)
    assert.ok(header.querySelector('.ask-dock-meta-btn') === null)
  })

  test('clicking the source badge opens the corresponding child conversation drawer', async () => {
    installFetch()
    const store = makeStore()
    await renderAskDock(store, 1)
    await actClick(sourceButtons().find((b) => b.textContent === 'From #11'))
    assert.deepEqual(store.getRightStage().tabs, [{ kind: 'conversation', conversationId: 11 }])
  })

  test('submitting a descendant ask answer goes through the original asksApi with the CAS watermark', async () => {
    installFetch()
    await renderAskDock(makeStore(), 1)
    const cards = [...document.querySelectorAll('.ask-dock')]
    assert.equal(cards.length, 3)
    const childCard = cards[1]!
    await actType(childCard.querySelector<HTMLInputElement>('input.input'), 'yes')
    await actClick(buttonByText(childCard, 'Submit'))
    await settle(10)
    assert.equal(posts().length, 1)
    assert.equal(posts()[0]?.url, '/api/asks/ask-child/answer')
    assert.deepEqual(posts()[0]?.json, { answers: { word: 'yes' }, expectedStateSeq: 42 })
  })

  test('cancelling a descendant ask goes through the original asksApi cancel', async () => {
    installFetch()
    await renderAskDock(makeStore(), 1)
    const grandCard = document.querySelectorAll('.ask-dock')[2]!
    await actClick(buttonByText(grandCard, /^Cancel$/))
    await settle(10)
    assert.equal(posts().length, 1)
    assert.equal(posts()[0]?.url, '/api/asks/ask-grand/cancel')
  })

  test('the same approval in an ancestor panel and a child drawer keeps form labels per instance', async () => {
    installFetch()
    const store = makeStore({ pendingAsks: [ask('shared-ask', 11, 42)] })
    await renderAskDock(store, 1)
    await mounted!.rerender(
      e(
        TestStoreProvider,
        { value: store },
        e(React.Fragment, null, e(AskDock, { conversationId: 1 }), e(AskDock, { conversationId: 11 })),
      ),
    )
    const inputs = [...document.querySelectorAll<HTMLInputElement>('.ask-dock input')]
    assert.equal(inputs.length, 2)
    assert.notEqual(inputs[0]!.id, inputs[1]!.id)
    for (const card of document.querySelectorAll('.ask-dock')) {
      assert.equal(card.querySelector('label')?.htmlFor, card.querySelector('input')?.id)
    }
  })

  test('a card disappears immediately once its ask leaves the pending state', async () => {
    installFetch()
    await renderAskDock(makeStore(), 1)
    assert.equal(cardTitles().length, 3)
    await mounted!.rerender(
      e(
        TestStoreProvider,
        { value: makeStore({ pendingAsks: pendingAsks.filter((a) => a.id !== 'ask-child') }) },
        e(AskDock, { conversationId: 1 }),
      ),
    )
    await settle(10)
    assert.deepEqual(cardTitles(), ['审批 ask-root', '审批 ask-grand'])
  })

  test('zh-CN locale: AskDock renders the Chinese catalog copy', async () => {
    installFetch()
    await renderAskDock(makeStore({ locale: 'zh-CN' }), 1)
    const buttons = [...document.querySelectorAll('.ask-dock-actions button')].map((b) => b.textContent)
    assert.ok(buttons.includes('取消') && buttons.includes('提交'))
    assert.ok(sourceButtons().some((b) => b.textContent === '来自 #11'))
  })

  test('setLocale switches AskDock copy en -> zh-CN -> en immediately in place', async () => {
    installFetch()
    let committedLocale: HelmxLocale = 'en'
    function Harness(): React.JSX.Element {
      const [locale, setLocale] = React.useState<HelmxLocale>('en')
      committedLocale = locale
      const store = React.useMemo(() => makeStore({ locale, setLocale }), [locale])
      return e(
        TestStoreProvider,
        { value: store },
        e(AskDock, { conversationId: 1 }),
        e('button', { type: 'button', onClick: () => setLocale(locale === 'en' ? 'zh-CN' : 'en') }, 'switch-locale'),
      )
    }
    await withMountedRoot(e(Harness), async ({ host }) => {
      const actionTexts = () => [...host.querySelectorAll('.ask-dock-actions button')].map((b) => b.textContent)
      assert.ok(actionTexts().includes('Submit'))
      const switchBtn = buttonByText(host, /^switch-locale$/)
      await actClick(switchBtn)
      assert.equal(committedLocale, 'zh-CN')
      assert.ok(actionTexts().includes('提交') && actionTexts().includes('取消'))
      await actClick(switchBtn)
      assert.equal(committedLocale, 'en')
      assert.ok(actionTexts().includes('Submit'))
    })
  })

  test('description stays visible with context terminalSnapshot, fenced snapshot strips delimiters, and single-confirm supports 1-click Approve/Reject', async () => {
    installFetch()
    const richAsks: AskSpec[] = [
      makeAsk({
        id: 'ask-ctx',
        title: 'Run shell command?',
        description: 'Needs confirmation before running rm -rf build/',
        context: { terminalSnapshot: '$ ls -la\nbuild/' },
        fields: [{ name: 'approve', label: 'Decision', type: 'confirm', required: true }],
        expectedStateSeq: 19,
        createdAt: 100,
      } as Partial<AskSpec>),
      makeAsk({
        id: 'ask-fence',
        title: 'Review output',
        description: 'Summary line before fence\n\n```text\nline-1\nline-2\n```',
        fields: [{ name: 'note', label: 'Note', type: 'text', required: true }],
        createdAt: 200,
      }),
    ]
    await renderAskDock(makeStore({ pendingAsks: richAsks }), 1)
    const cards = [...document.querySelectorAll<HTMLFormElement>('form.ask-dock')]
    assert.equal(cards.length, 2)

    const ctxCard = cards[0]!
    const confirmField = ctxCard.querySelector('.ask-dock-field')
    assert.equal(confirmField?.getAttribute('role'), 'group')
    const confirmLabelId = confirmField?.getAttribute('aria-labelledby') ?? ''
    assert.ok(confirmLabelId !== '')
    assert.equal(ctxCard.querySelector(`#${CSS.escape(confirmLabelId)}`)?.textContent, 'Decision')
    assert.match(ctxCard
      .querySelector('.ask-dock-desc')?.textContent ?? '', /Needs confirmation before running rm -rf build\//)
    assert.equal(
      [...ctxCard.querySelectorAll('.ask-dock-actions button')].filter((b) => b.textContent?.includes('Submit')).length,
      0,
    )

    await actClick(buttonByText(ctxCard.querySelector('.ask-dock-confirm-actions')!, 'Approve'))
    await settle(10)
    assert.equal(posts().length, 1)
    assert.equal(posts()[0]!.url, '/api/asks/ask-ctx/answer')
    assert.deepEqual(posts()[0]!.json, { answers: { approve: 'true' }, expectedStateSeq: 19 })

    const fenceCard = cards[1]!
    assert.equal(fenceCard.querySelector('.ask-dock-desc')?.textContent, 'Summary line before fence')
    const snapToggle = fenceCard.querySelector<HTMLButtonElement>('.ask-dock-snapshot-btn')!
    assert.equal(snapToggle.getAttribute('aria-expanded'), 'false')
    await actClick(snapToggle)
    assert.equal(snapToggle.getAttribute('aria-expanded'), 'true')
    const snapPre = fenceCard.querySelector<HTMLElement>('.ask-dock-snapshot-pre')
    assert.equal(snapPre?.tabIndex, 0)
    const snapText = snapPre?.querySelector('code')?.textContent ?? ''
    assert.equal(snapText, 'line-1\nline-2')
    assert.equal(snapText.includes('```'), false)

    await actType(fenceCard.querySelector<HTMLInputElement>('input.input'), 'looks good')
    await act(async () => {
      fenceCard.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    await settle(10)
    assert.equal(posts().length, 2)
    assert.equal(posts()[1]!.url, '/api/asks/ask-fence/answer')
    assert.deepEqual(posts()[1]!.json, { answers: { note: 'looks good' } })
  })

  test('LocalizedText AskSpec renders zh-CN title/description/labels/select options/input placeholder and switches live to en across AskDock', async () => {
    installFetch()
    const bilingualAsk = makeAsk({
      id: 'ask-plan-i18n',
      ownerPluginId: 'builtin:plan',
      title: { en: 'Plan Approval v1: Refactor Auth', 'zh-CN': '计划审批 v1：Refactor Auth' },
      description: { en: 'English summary', 'zh-CN': '中文方案摘要' },
      fields: [
        {
          name: 'decision',
          label: { en: 'Decision', 'zh-CN': '审批决策' },
          type: 'select',
          required: true,
          options: [
            { value: 'approve', label: { en: 'Approve & keep current context', 'zh-CN': '批准并保留当前上下文' } },
            { value: 'revise', label: { en: 'Request revisions', 'zh-CN': '要求修订方案' } },
          ],
        },
        { name: 'feedback', label: { en: 'Feedback (optional)', 'zh-CN': '补充意见（可选）' }, type: 'text', required: false },
      ],
      createdAt: 300,
    })
    function Harness(): React.JSX.Element {
      const [locale, setLocale] = React.useState<HelmxLocale>('zh-CN')
      const store = React.useMemo(() => makeStore({ locale, setLocale, pendingAsks: [bilingualAsk] }), [locale])
      return e(
        TestStoreProvider,
        { value: store },
        e(AskDock, { conversationId: 1 }),
        e('button', { type: 'button', onClick: () => setLocale(locale === 'zh-CN' ? 'en' : 'zh-CN') }, 'toggle-locale'),
      )
    }
    await withMountedRoot(e(Harness), async ({ host }) => {
      assert.equal(host.querySelector('.ask-dock-title')?.textContent, '计划审批 v1：Refactor Auth')
      assert.equal(host.querySelector('.ask-dock-desc')?.textContent, '中文方案摘要')
      const fieldLabelsZh = [...host.querySelectorAll('.ask-dock-field label')].map((el) => el.textContent ?? '')
      assert.ok(fieldLabelsZh.some((t) => t.includes('审批决策')) && fieldLabelsZh.some((t) => t.includes('补充意见（可选）')))
      assert.equal(host.querySelector<HTMLInputElement>('input.input')?.placeholder, '补充意见（可选）')

      const selectTrigger = host.querySelector<HTMLButtonElement>('.helmx-select-trigger')!
      assert.ok(selectTrigger !== null)
      await actKey(selectTrigger, 'Enter')
      const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
      const zhTexts = options.map((el) => el.textContent ?? '')
      assert.ok(zhTexts.some((t) => t.includes('批准并保留当前上下文')) && zhTexts.some((t) => t.includes('要求修订方案')))
      await actClick(options.find((el) => (el.textContent ?? '').includes('批准并保留当前上下文')))
      assert.equal(selectTrigger.querySelector('.helmx-select-label')?.textContent, '批准并保留当前上下文')

      await actClick(buttonByText(host, /^toggle-locale$/))
      assert.equal(host.querySelector('.ask-dock-title')?.textContent, 'Plan Approval v1: Refactor Auth')
      assert.equal(host.querySelector('.ask-dock-desc')?.textContent, 'English summary')
      assert.equal(host.querySelector<HTMLInputElement>('input.input')?.placeholder, 'Feedback (optional)')
      assert.equal(selectTrigger.querySelector('.helmx-select-label')?.textContent, 'Approve & keep current context')
    })
  })

  test('choice radio group, model picker field, defaultValue prefill, and hint rendering work together cleanly', async () => {
    installFetch()
    const choiceAsk = makeAsk({
      id: 'ask-rich-fields',
      title: 'Clarify Execution',
      hint: 'Reply directly in composer if you want to skip this form.',
      fields: [
        {
          name: 'strategy',
          label: 'Strategy',
          type: 'choice',
          required: true,
          defaultValue: 'handoff',
          options: [
            { label: 'Fresh context', description: 'Clears planning noise before execution.', value: 'handoff' },
            { label: 'Same session', description: 'Continues in the current thread.', value: 'same' },
          ],
        },
        { name: 'executionModel', label: 'Execution Model', type: 'model', defaultValue: 'openai/gpt-5' },
        { name: 'secondaryModel', label: 'Fallback Model', type: 'model' },
      ],
      createdAt: 100,
    })
    await renderAskDock(makeStore({ pendingAsks: [choiceAsk] }), 1)

    assert.ok(document.querySelector('[role="radiogroup"]') !== null)
    const radios = radiosIn()
    assert.equal(radios.length, 2)
    assert.deepEqual(checkedOf(radios), ['true', 'false'])
    assert.match(radios[0]?.textContent ?? '', /Clears planning noise before execution\./)
    assert.equal(
      document.querySelector('.ask-dock-hint')?.textContent,
      'Reply directly in composer if you want to skip this form.',
    )

    assert.equal(document.querySelectorAll('.helmx-model-picker-field').length, 2)
    const modelButtons = [...document.querySelectorAll<HTMLButtonElement>('button.helmx-model-picker-trigger')]
    assert.equal(modelButtons.length, 2)
    assert.equal(modelButtons[0]?.getAttribute('role'), 'combobox')
    assert.match(modelButtons[0]?.textContent ?? '', /gpt-5/)
    assert.match(modelButtons[1]?.textContent ?? '', /Keep current/)

    await actClick(radios[1])
    assert.deepEqual(checkedOf(radios), ['false', 'true'])

    const submitBtn = document.querySelector<HTMLButtonElement>('button[type="submit"]')!
    assert.ok(submitBtn && !submitBtn.disabled)
    await actClick(submitBtn)
    assert.equal(posts().length, 1)
    assert.equal(posts()[0]?.url, '/api/asks/ask-rich-fields/answer')
    assert.deepEqual(posts()[0]?.json, { answers: { strategy: 'same', executionModel: 'openai/gpt-5' } })
  })

  test('choice radiogroup implements WAI-ARIA roving tabIndex and Arrow/Home/End keyboard navigation', async () => {
    installFetch()
    const multiChoiceAsk = makeAsk({
      id: 'ask-choice-kbd',
      title: 'Pick Execution Mode',
      fields: [
        {
          name: 'mode',
          label: 'Mode',
          type: 'choice',
          required: true,
          options: [
            { value: 'alpha', label: 'Alpha' },
            { value: 'beta', label: 'Beta' },
            { value: 'gamma', label: 'Gamma' },
          ],
        },
      ],
      createdAt: 100,
    })
    await renderAskDock(makeStore({ pendingAsks: [multiChoiceAsk] }), 1)

    const radios = radiosIn(document.querySelector('[role="radiogroup"]')!)
    assert.equal(radios.length, 3)
    assert.deepEqual(tabIndexesOf(radios), [0, -1, -1])
    assert.deepEqual(checkedOf(radios), ['false', 'false', 'false'])

    radios[0]!.focus()
    assert.ok(document.activeElement === radios[0])

    const steps: Array<[number, string, number, number[]]> = [
      [0, 'ArrowDown', 1, [-1, 0, -1]],
      [1, 'ArrowRight', 2, [-1, -1, 0]],
      [2, 'ArrowDown', 0, [0, -1, -1]],
      [0, 'ArrowUp', 2, [-1, -1, 0]],
      [2, 'ArrowLeft', 1, [-1, 0, -1]],
      [1, 'Home', 0, [0, -1, -1]],
      [0, 'End', 2, [-1, -1, 0]],
    ]
    for (const [from, key, to, tabs] of steps) {
      const ev = await actKey(radios[from], key)
      assert.equal(ev.defaultPrevented, true)
      assert.ok(document.activeElement === radios[to])
      assert.deepEqual(tabIndexesOf(radios), tabs)
    }

    const altLeftEv = await actKey(radios[2], 'ArrowLeft', { altKey: true })
    assert.equal(altLeftEv.defaultPrevented, false)
    assert.ok(document.activeElement === radios[2])
    assert.deepEqual(checkedOf(radios), ['false', 'false', 'true'])

    await actClick(document.querySelector<HTMLButtonElement>('button[type="submit"]'))
    assert.equal(posts().length, 1)
    assert.deepEqual(posts()[0]?.json, { answers: { mode: 'gamma' } })
  })

  test('choice radiogroup pre-selected defaultValue gets initial tabIndex=0 and ignores arrow keys while submitting (disabled)', async () => {
    const gate = deferred<void>()
    installFetch(200, gate.promise)
    const preselectedAsk = makeAsk({
      id: 'ask-choice-default',
      title: 'Confirm Target',
      fields: [
        {
          name: 'target',
          label: 'Target',
          type: 'choice',
          required: true,
          defaultValue: 'second',
          options: [
            { value: 'first', label: 'First' },
            { value: 'second', label: 'Second' },
          ],
        },
      ],
      createdAt: 100,
    })
    await renderAskDock(makeStore({ pendingAsks: [preselectedAsk] }), 1)

    const radios = radiosIn(document.querySelector('[role="radiogroup"]')!)
    assert.deepEqual(tabIndexesOf(radios), [-1, 0])
    assert.deepEqual(checkedOf(radios), ['false', 'true'])

    await actClick(document.querySelector<HTMLButtonElement>('button[type="submit"]'))
    assert.equal(radios[1]?.disabled, true)

    const ev = await actKey(radios[1], 'ArrowUp')
    assert.equal(ev.defaultPrevented, false)
    assert.deepEqual(checkedOf(radios), ['false', 'true'])

    gate.resolve()
    await settle(10)
  })

  test('model field with thinkingLevelField shows thinking chips, updates both answers atomically, and resets both', async () => {
    installFetch()
    const thinkingAsk = makeAsk({
      id: 'ask-model-thinking',
      title: 'Approve With Thinking Level',
      fields: [
        {
          name: 'decision',
          label: 'Decision',
          type: 'choice',
          required: true,
          defaultValue: 'approve_handoff',
          options: [{ label: 'Approve', value: 'approve_handoff' }],
        },
        {
          name: 'executionModel',
          label: 'Execution Model',
          type: 'model',
          defaultValue: 'openai/gpt-5',
          thinkingLevelField: 'executionThinkingLevel',
        },
      ],
      createdAt: 100,
    })
    const store = makeStore({
      pendingAsks: [thinkingAsk],
      models: [
        {
          id: 'openai/gpt-5',
          provider: 'openai',
          modelId: 'gpt-5',
          label: 'GPT-5',
          available: true,
          contextWindow: 200_000,
          thinkingLevels: ['off', 'low', 'medium', 'high'],
        },
      ],
    })
    await renderAskDock(store, 1)

    const modelBtn = document.querySelector<HTMLButtonElement>('button.composer-model-button')!
    assert.ok(modelBtn !== null)
    assert.match(modelBtn.textContent ?? '', /gpt-5/)

    await actClick(modelBtn)
    const levelChips = [...document.querySelectorAll<HTMLButtonElement>('.composer-model-level-chip')]
    assert.deepEqual(levelChips.map((c) => c.textContent?.trim()), ['off', 'low', 'medium', 'high'])

    await actClick(levelChips.find((c) => c.textContent?.trim() === 'high'))
    assert.match(modelBtn.textContent ?? '', /gpt-5/)
    assert.match(modelBtn.textContent ?? '', /high/)

    const submitBtn = document.querySelector<HTMLButtonElement>('button[type="submit"]')!
    await actClick(submitBtn)
    assert.equal(posts().length, 1)
    assert.deepEqual(posts()[0]?.json, {
      answers: { decision: 'approve_handoff', executionModel: 'openai/gpt-5', executionThinkingLevel: 'high' },
    })

    await actClick(modelBtn)
    await actClick(document.querySelector<HTMLButtonElement>('.composer-model-popover .composer-model-reset'))
    assert.match(modelBtn.textContent ?? '', /Keep current/)
    assert.equal((modelBtn.textContent ?? '').includes('high'), false)
    await actClick(submitBtn)
    assert.equal(posts().length, 2)
    assert.deepEqual(posts()[1]?.json, {
      answers: { decision: 'approve_handoff', executionModel: '', executionThinkingLevel: '' },
    })
  })

  test('minimalist question AskDock hides empty radio circles, promotes generic single-question label, and submits immediately on click', async () => {
    installFetch()
    const genericSingleAsk = qAsk(
      'ask-q-generic',
      { en: 'Clarifying Questions', 'zh-CN': '问题确认' },
      [
        {
          name: 'framework',
          label: 'Which framework should we scaffold?',
          type: 'choice',
          required: true,
          options: [
            { value: 'react', label: 'React', recommended: true, description: 'Team default' },
            { value: 'vue', label: 'Vue', description: 'Lightweight SPA' },
          ],
        },
      ],
      { ownerPluginId: 'core:ask_user' },
    )
    await renderAskDock(makeStore({ pendingAsks: [genericSingleAsk] }), 1)

    const card = document.querySelector<HTMLFormElement>('form.ask-dock')!
    assert.ok(card.classList.contains('ask-dock--question'))
    assert.equal(card.getAttribute('data-ask-kind'), 'question')
    assert.equal(document.querySelectorAll('.ask-dock-choice-radio').length, 0)
    assert.equal(card.querySelectorAll('.ask-dock-choice-check').length, 0)
    assert.ok(card.querySelector('.ask-dock-header .helmx-status-light') === null)
    assert.equal(card.querySelector('.ask-dock-title')?.textContent, 'Which framework should we scaffold?')
    assert.equal(card.querySelectorAll('.ask-dock-field label').length, 0)
    assert.deepEqual([...card.querySelectorAll('.ask-dock-choice-key')].map((el) => el.textContent), ['1', '2'])
    assert.match(card.querySelector('.ask-dock-choice-badge')?.textContent ?? '', /Recommended/)

    const actionLabels = [...card.querySelectorAll<HTMLButtonElement>('.ask-dock-actions button')].map((b) =>
      b.textContent?.trim(),
    )
    assert.ok(actionLabels.includes('Skip') && actionLabels.includes('Confirm'))

    const radios = radiosIn(card)
    await actClick(radios[1])
    assert.equal(radios[1]?.getAttribute('aria-checked'), 'true')
    assert.equal(card.querySelectorAll('.ask-dock-choice-check').length, 1)
    assert.equal(posts().length, 1)
    assert.deepEqual(posts()[0]?.json, { answers: { framework: 'vue' } })
  })

  test('multi-select choice uses role=checkbox, supports inline Other custom input + IME Enter guard, and submits string[]', async () => {
    installFetch()
    const multiAsk = qAsk('ask-q-multi', 'Capabilities', [
      {
        name: 'features',
        label: 'Select features to enable',
        type: 'choice',
        multiple: true,
        allowCustom: true,
        required: true,
        placeholder: 'Add custom capability...',
        options: [
          { value: 'auth', label: 'Authentication' },
          { value: 'db', label: 'Database' },
        ],
      },
    ])
    await renderAskDock(makeStore({ pendingAsks: [multiAsk] }), 1)

    assert.ok(document.querySelector('[role="group"]') !== null)
    const boxes = boxesIn()
    assert.equal(boxes.length, 3)

    await actClick(boxes[0])
    await actClick(boxes[1])
    assert.deepEqual(checkedOf(boxes.slice(0, 2)), ['true', 'true'])

    await actClick(boxes[2])
    assert.equal(boxes[2]?.getAttribute('aria-checked'), 'true')
    const customInput = document.querySelector<HTMLInputElement>('.ask-dock-choice-custom input.input')!
    assert.ok(customInput !== null)
    assert.equal(customInput.placeholder, 'Add custom capability...')
    assert.ok(document.activeElement === customInput)

    await actType(customInput, 'audit-log')
    const composingEnter = await actKey(customInput, 'Enter', { isComposing: true })
    assert.equal(composingEnter.defaultPrevented, true)
    assert.equal(posts().length, 0)

    await actClick(document.querySelector<HTMLButtonElement>('button[type="submit"]'))
    assert.equal(posts().length, 1)
    assert.deepEqual(posts()[0]?.json, { answers: { features: ['auth', 'db', 'audit-log'] } })
  })

  test('digit shortcuts 1-9 select preset or activate Other without stealing focus inside inputs', async () => {
    installFetch()
    const customSingleAsk = qAsk('ask-q-digits', 'Target Runtime', [
      {
        name: 'runtime',
        label: 'Runtime',
        type: 'choice',
        allowCustom: true,
        required: true,
        options: [
          { value: 'node', label: 'Node.js' },
          { value: 'deno', label: 'Deno' },
        ],
      },
    ])
    await renderAskDock(makeStore({ pendingAsks: [customSingleAsk] }), 1)

    const card = document.querySelector<HTMLFormElement>('form.ask-dock')!
    const radios = radiosIn(card)
    card.focus()

    await actKey(card, '2')
    assert.equal(radios[1]?.getAttribute('aria-checked'), 'true')
    assert.equal(posts().length, 0)

    await actKey(card, '3')
    const customInput = card.querySelector<HTMLInputElement>('.ask-dock-choice-custom input.input')!
    assert.ok(customInput !== null && document.activeElement === customInput)

    await actKey(customInput, '1')
    assert.equal(radios[0]?.getAttribute('aria-checked'), 'false')

    await actType(customInput, 'bun')
    await actKey(customInput, 'Enter')
    assert.equal(posts().length, 1)
    assert.deepEqual(posts()[0]?.json, { answers: { runtime: 'bun' } })
  })

  test('multi-question prompt renders 1/N stepper, hides inactive steps, auto-advances on single-select click, and submits via Confirm', async () => {
    installFetch()
    const stepperAsk = qAsk('ask-q-stepper', 'Service Wizard', [
      {
        name: 'transport',
        label: 'Transport',
        type: 'choice',
        required: true,
        options: [
          { value: 'http', label: 'HTTP' },
          { value: 'grpc', label: 'gRPC' },
        ],
      },
      {
        name: 'addons',
        label: 'Add-ons',
        type: 'choice',
        multiple: true,
        required: true,
        options: [
          { value: 'metrics', label: 'Metrics' },
          { value: 'tracing', label: 'Tracing' },
        ],
      },
      {
        name: 'notes',
        label: 'Notes',
        type: 'text',
        multiline: true,
        required: false,
        placeholder: 'Optional rollout notes',
      },
    ])
    await renderAskDock(makeStore({ pendingAsks: [stepperAsk] }), 1)

    const card = document.querySelector<HTMLFormElement>('form.ask-dock')!
    const counter = () => card.querySelector('.ask-dock-step-counter')?.textContent?.trim()
    const panels = [...card.querySelectorAll<HTMLElement>('.ask-dock-step-panel')]
    assert.equal(counter(), '1 / 3')
    assert.deepEqual(panels.map((p) => p.hidden), [false, true, true])

    const step0Radios = radiosIn(panels[0]!)
    await actKey(step0Radios[0], 'ArrowDown')
    assert.equal(counter(), '1 / 3')

    await actClick(step0Radios[0])
    assert.equal(counter(), '2 / 3')
    assert.deepEqual(panels.map((p) => p.hidden), [true, false, true])

    const step1Boxes = boxesIn(panels[1]!)
    await actClick(step1Boxes[0])
    await actClick(step1Boxes[1])
    assert.equal(counter(), '2 / 3')

    assert.equal(card.querySelectorAll('.ask-dock-step-pill').length, 0)
    const prevBtn = card.querySelector<HTMLButtonElement>('.ask-dock-step-nav-btn[aria-label="Previous"]')!
    const nextBtn = card.querySelector<HTMLButtonElement>('.ask-dock-step-nav-btn[aria-label="Next"]')!
    await actClick(prevBtn)
    assert.equal(counter(), '1 / 3')
    await actClick(nextBtn)
    assert.equal(counter(), '2 / 3')
    await actClick(nextBtn)
    assert.equal(counter(), '3 / 3')

    const textarea = panels[2]!.querySelector<HTMLTextAreaElement>('textarea.textarea')!
    assert.ok(textarea !== null)
    await actType(textarea, 'canary first')

    await actClick(card.querySelector<HTMLButtonElement>('button[type="submit"]'))
    assert.equal(posts().length, 1)
    assert.deepEqual(posts()[0]?.json, {
      answers: { transport: 'http', addons: ['metrics', 'tracing'], notes: 'canary first' },
    })
  })

  test('TraceRow renders chronological ask_user prompts (running, answered inline summary + clean Q&A without Raw JSON, skipped, superseded)', async () => {
    const askTool = (key: string, callId: string, extra: Record<string, unknown>) => ({
      key,
      toolName: 'ask_user',
      callId,
      status: 'done' as const,
      isError: false,
      ...extra,
    })
    await withMountedRoot(
      e(
        TestStoreProvider,
        { value: makeStore() },
        e(
          'div',
          null,
          e(TraceRow, {
            conversationId: 1,
            defaultOpen: false,
            tool: askTool('tool:ask_user:running', 'call-run', {
              status: 'running',
              input: { questions: [{ id: 'db', question: 'Pick engine' }] },
            }),
          }),
          e(TraceRow, {
            conversationId: 1,
            defaultOpen: false,
            tool: askTool('tool:ask_user:answered', 'call-ans', {
              presentationMeta: {
                title: 'Clarifying Questions',
                questionCount: 1,
                outcome: 'answered',
                items: [{ id: 'db', question: 'Engine?', answer: 'sqlite (SQLite)' }],
              },
            }),
          }),
          e(TraceRow, {
            conversationId: 1,
            defaultOpen: false,
            tool: askTool('tool:ask_user:cancelled', 'call-cancel', {
              presentationMeta: { title: 'Optional Note', questionCount: 1, outcome: 'cancelled' },
            }),
          }),
          e(TraceRow, {
            conversationId: 1,
            defaultOpen: false,
            tool: askTool('tool:ask_user:superseded', 'call-sup', {
              presentationMeta: { title: 'Old Prompt', questionCount: 1, outcome: 'superseded' },
            }),
          }),
          e(ToolExpandedBody, {
            conversationId: 1,
            tool: askTool('tool:ask_user:named', 'call-named', {
              presentationMeta: {
                title: 'Database Choice',
                questionCount: 1,
                outcome: 'answered',
                items: [{ id: 'db', question: 'Engine?', answer: 'sqlite (SQLite)' }],
              },
            }),
          }),
        ),
      ),
      async ({ host }) => {
        const rows = [...host.querySelectorAll<HTMLButtonElement>('button.helmx-timeline-row-body')]
        assert.equal(rows.length, 4)

        assert.match(rows[0]!.textContent ?? '', /Question/)
        assert.match(rows[0]!.textContent ?? '', /Pick engine/)
        assert.match(rows[0]!.textContent ?? '', /Awaiting reply/)

        assert.match(rows[1]!.textContent ?? '', /Engine\? → sqlite \(SQLite\)/)
        assert.match(rows[1]!.textContent ?? '', /Replied/)
        await actClick(rows[1])
        const answeredExpanded = rows[1]!
          .closest('.helmx-timeline-row-container')!
          .nextElementSibling!.querySelector('.trace-expanded-body')!
        assert.ok(answeredExpanded !== null)
        assert.ok(answeredExpanded.querySelector('.ask-user-tool-head') === null)
        assert.match(
          answeredExpanded.querySelector('.ask-user-tool-items')?.textContent ?? '',
          /Engine\?.*sqlite \(SQLite\)/,
        )
        assert.ok(answeredExpanded.querySelector('.trace-raw-toggle') === null)

        assert.match(rows[2]!.textContent ?? '', /Optional Note/)
        assert.match(rows[2]!.textContent ?? '', /Skipped/)
        assert.match(rows[3]!.textContent ?? '', /Old Prompt/)
        assert.match(rows[3]!.textContent ?? '', /Superseded/)

        const toolHead = host.querySelector('.ask-user-tool-head')?.textContent ?? ''
        assert.match(toolHead, /Database Choice/)
        assert.match(toolHead, /1 question/)
        assert.match(toolHead, /Answered/)
      },
    )
  })

  test('auto-focuses primary control on mount from body or empty managed composer (Source & WYSIWYG), without stealing focus from non-empty draft', async () => {
    installFetch()
    const baseAsk = qAsk('ask-autofocus-1', 'AutoFocus Pick', [
      {
        name: 'pick',
        label: 'Pick',
        type: 'choice',
        required: true,
        options: [
          { value: 'a', label: 'Option A' },
          { value: 'b', label: 'Option B' },
        ],
      },
    ])

    document.body.focus()
    await renderAskDock(makeStore({ pendingAsks: [baseAsk] }), 1)
    assert.ok(document.activeElement === radiosIn()[0])

    const cases: Array<{ id: string; setup: () => HTMLElement; stealsFocus: boolean }> = [
      {
        id: 'ask-autofocus-2',
        stealsFocus: true,
        setup: () => {
          const el = document.createElement('textarea')
          el.className = 'helmx-md-source-textarea'
          el.setAttribute('data-composer-draft-managed', 'true')
          el.value = ''
          return el
        },
      },
      {
        id: 'ask-autofocus-3',
        stealsFocus: false,
        setup: () => {
          const el = document.createElement('textarea')
          el.className = 'helmx-md-source-textarea'
          el.setAttribute('data-composer-draft-managed', 'true')
          el.value = 'User is typing a message'
          return el
        },
      },
      {
        id: 'ask-autofocus-4',
        stealsFocus: true,
        setup: () => {
          const el = document.createElement('div')
          el.className = 'ProseMirror helmx-md-prosemirror'
          el.setAttribute('contenteditable', 'true')
          el.setAttribute('data-composer-draft-managed', 'true')
          el.tabIndex = 0
          el.innerHTML = '<p><br></p>'
          return el
        },
      },
      {
        id: 'ask-autofocus-5',
        stealsFocus: false,
        setup: () => {
          const el = document.createElement('div')
          el.className = 'ProseMirror helmx-md-prosemirror'
          el.setAttribute('contenteditable', 'true')
          el.setAttribute('data-composer-draft-managed', 'true')
          el.tabIndex = 0
          el.innerHTML = '<p>User is typing markdown</p>'
          return el
        },
      },
    ]

    for (const c of cases) {
      const el = c.setup()
      document.body.appendChild(el)
      el.focus()
      assert.ok(document.activeElement === el)
      await renderAskDock(makeStore({ pendingAsks: [{ ...baseAsk, id: c.id }] }), 1)
      assert.ok(document.activeElement === (c.stealsFocus ? radiosIn()[0] : el))
      el.remove()
    }
  })

  test('window-level keyboard navigation operates AskDock when focus is outside card, and yields when modal or unfocused split is active', async () => {
    installFetch()
    const winAsk = qAsk('ask-win-kbd', 'Window Kbd', [
      {
        name: 'env',
        label: 'Env',
        type: 'choice',
        required: true,
        options: [
          { value: 'dev', label: 'Dev' },
          { value: 'prod', label: 'Prod' },
        ],
      },
    ])
    const store = makeStore({ pendingAsks: [winAsk] })
    await renderAskDock(store, 1)

    const timelineScroll = document.createElement('div')
    timelineScroll.className = 'timeline-scroll'
    timelineScroll.tabIndex = 0
    document.body.appendChild(timelineScroll)
    timelineScroll.focus()
    assert.ok(document.activeElement === timelineScroll)

    const radios = radiosIn()
    for (const key of ['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', '2']) {
      const ev = await actKey(timelineScroll, key)
      assert.equal(ev.defaultPrevented, false)
      assert.ok(document.activeElement === timelineScroll)
    }
    assert.equal(radios[1]?.getAttribute('aria-checked'), 'false')

    timelineScroll.blur()
    assert.ok(document.activeElement === document.body)

    const hydrateNav = store as unknown as { patchNav: (patch: Record<string, unknown>) => void }
    await act(async () => {
      hydrateNav.patchNav({ activeModal: { kind: 'shortcuts' } })
    })
    await actKey(window, '2')
    assert.equal(radios[1]?.getAttribute('aria-checked'), 'false')

    await act(async () => {
      hydrateNav.patchNav({
        activeModal: null,
        rightStage: { tabs: [{ kind: 'conversation', conversationId: 9 }], activeKey: 'c:9', mru: ['c:9'] },
        focusedPanel: 'split',
      })
    })
    await actKey(window, '2')
    assert.equal(radios[1]?.getAttribute('aria-checked'), 'false')

    await act(async () => {
      hydrateNav.patchNav({ focusedPanel: 'primary', rightStage: { tabs: [], activeKey: '', mru: [] } })
    })
    assert.ok(document.activeElement === document.body)

    await actKey(window, 'ArrowDown')
    assert.ok(document.activeElement === radios[0])
    assert.equal(radios[0]?.getAttribute('aria-checked'), 'true')

    radios[0]!.blur()
    await actKey(window, '2')
    assert.equal(radios[1]?.getAttribute('aria-checked'), 'true')
    await actKey(window, 'Enter')
    assert.equal(posts().length, 1)
    assert.deepEqual(posts()[0]?.json, { answers: { env: 'prod' } })
    timelineScroll.remove()
  })

  test('single-select ArrowDown selects option and Enter on focused option submits immediately', async () => {
    installFetch()
    const singleAsk = qAsk('ask-single-enter', 'Single Enter Submit', [
      {
        name: 'choice',
        label: 'Choice',
        type: 'choice',
        required: true,
        options: [
          { value: 'first', label: 'First' },
          { value: 'second', label: 'Second' },
        ],
      },
    ])
    await renderAskDock(makeStore({ pendingAsks: [singleAsk] }), 1)
    const radios = radiosIn()
    assert.ok(document.activeElement === radios[0])

    await actKey(radios[0], 'ArrowDown')
    assert.ok(document.activeElement === radios[1])
    assert.equal(radios[1]?.getAttribute('aria-checked'), 'true')
    assert.equal(posts().length, 0)

    const enterEv = await actKey(radios[1], 'Enter')
    assert.equal(enterEv.defaultPrevented, true)
    assert.equal(posts().length, 1)
    assert.deepEqual(posts()[0]?.json, { answers: { choice: 'second' } })
  })

  test('multi-select supports ArrowUp/Down/Home/End focus movement without toggling and Enter confirms string[]', async () => {
    installFetch()
    const multiAsk = qAsk('ask-multi-kbd', 'Multi Select Keyboard', [
      {
        name: 'items',
        label: 'Items',
        type: 'choice',
        multiple: true,
        required: true,
        options: [
          { value: 'alpha', label: 'Alpha' },
          { value: 'beta', label: 'Beta' },
          { value: 'gamma', label: 'Gamma' },
        ],
      },
    ])
    await renderAskDock(makeStore({ pendingAsks: [multiAsk] }), 1)

    const boxes = boxesIn()
    assert.deepEqual(tabIndexesOf(boxes), [0, -1, -1])
    assert.ok(document.activeElement === boxes[0])

    await actKey(boxes[0], 'ArrowDown')
    assert.ok(document.activeElement === boxes[1])
    assert.deepEqual(tabIndexesOf(boxes), [-1, 0, -1])
    assert.deepEqual(checkedOf(boxes), ['false', 'false', 'false'])

    await actClick(boxes[1])
    assert.equal(boxes[1]?.getAttribute('aria-checked'), 'true')

    await actKey(boxes[1], 'End')
    assert.ok(document.activeElement === boxes[2])
    await actClick(boxes[2])
    assert.deepEqual(checkedOf(boxes), ['false', 'true', 'true'])

    const enterEv = await actKey(boxes[2], 'Enter')
    assert.equal(enterEv.defaultPrevented, true)
    assert.equal(posts().length, 1)
    assert.deepEqual(posts()[0]?.json, { answers: { items: ['beta', 'gamma'] } })
  })

  test('stepper end-to-end pure keyboard flow advances across steps, keeps focus on active control, supports PgUp/PgDn, and submits on final Enter', async () => {
    installFetch()
    const wizardAsk = qAsk('ask-wizard-kbd', 'Wizard Kbd Flow', [
      {
        name: 'framework',
        label: 'Framework',
        type: 'choice',
        required: true,
        options: [
          { value: 'react', label: 'React' },
          { value: 'vue', label: 'Vue' },
        ],
      },
      {
        name: 'addons',
        label: 'Add-ons',
        type: 'choice',
        multiple: true,
        required: true,
        options: [
          { value: 'lint', label: 'Lint' },
          { value: 'test', label: 'Tests' },
        ],
      },
      { name: 'extra', label: 'Extra note', type: 'text', required: false },
    ])
    await renderAskDock(makeStore({ pendingAsks: [wizardAsk] }), 1)

    const card = document.querySelector<HTMLFormElement>('form.ask-dock')!
    const counter = () => card.querySelector('.ask-dock-step-counter')?.textContent?.trim()
    const panels = [...card.querySelectorAll<HTMLElement>('.ask-dock-step-panel')]
    assert.equal(counter(), '1 / 3')

    await actKey(radiosIn(panels[0]!)[0], '2')
    assert.equal(counter(), '2 / 3')
    const step2Boxes = boxesIn(panels[1]!)
    assert.ok(document.activeElement === step2Boxes[0])

    await actKey(step2Boxes[0], 'ArrowDown')
    assert.ok(document.activeElement === step2Boxes[1])
    await actClick(step2Boxes[1])
    await actKey(step2Boxes[1], 'Enter')
    assert.equal(counter(), '3 / 3')
    const step3Input = panels[2]!.querySelector<HTMLInputElement>('input.input')!
    assert.ok(document.activeElement === step3Input)

    const escEv = await actKey(step3Input, 'Escape')
    assert.equal(escEv.defaultPrevented, true)
    assert.ok(document.activeElement === card)

    await actKey(card, 'PageUp')
    assert.equal(counter(), '2 / 3')
    await actKey(card, 'PageDown')
    assert.equal(counter(), '3 / 3')

    await actType(step3Input, 'strict mode')
    await actKey(step3Input, 'Enter')
    assert.equal(posts().length, 1)
    assert.deepEqual(posts()[0]?.json, { answers: { framework: 'vue', addons: ['test'], extra: 'strict mode' } })
  })

  test('digit shortcut opening Other on single-select clears prior preset and Escape returns focus to Other option button', async () => {
    installFetch()
    const askOther = qAsk('ask-other-esc', 'Other Escape Test', [
      {
        name: 'tool',
        label: 'Build tool',
        type: 'choice',
        required: true,
        defaultValue: 'vite',
        options: [
          { value: 'vite', label: 'Vite' },
          { value: 'esbuild', label: 'esbuild' },
        ],
        allowCustom: true,
      },
    ])
    await renderAskDock(makeStore({ pendingAsks: [askOther] }), 1)

    const card = document.querySelector<HTMLFormElement>('form.ask-dock')!
    const radios = radiosIn(card)
    assert.equal(radios[0]?.getAttribute('aria-checked'), 'true')
    assert.ok(document.activeElement === radios[0])

    await actKey(radios[0], '3')
    assert.equal(radios[0]?.getAttribute('aria-checked'), 'false')
    assert.equal(radios[2]?.getAttribute('aria-checked'), 'true')
    const customInput = card.querySelector<HTMLInputElement>('.ask-dock-choice-custom input.input')!
    assert.ok(document.activeElement === customInput)
    assert.equal(card.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled, true)

    const escEv = await actKey(customInput, 'Escape')
    assert.equal(escEv.defaultPrevented, true)
    assert.ok(document.activeElement === radios[2])
  })

  test('Escape moves focus to Skip/Cancel button safely, and second Escape on Skip yields to global abort', async () => {
    installFetch()
    const skipAsk = qAsk('ask-esc-skip', 'Esc Skip Check', [
      {
        name: 'pick',
        label: 'Pick',
        type: 'choice',
        required: true,
        options: [
          { value: 'a', label: 'Alpha' },
          { value: 'b', label: 'Beta' },
        ],
      },
    ])
    await renderAskDock(makeStore({ pendingAsks: [skipAsk] }), 1)
    const card = document.querySelector<HTMLFormElement>('form.ask-dock')!
    const radios = radiosIn(card)
    const skipBtn = card.querySelector<HTMLButtonElement>('.ask-dock-actions-left button')!
    assert.ok(document.activeElement === radios[0])

    const firstEsc = await actKey(radios[0], 'Escape')
    assert.equal(firstEsc.defaultPrevented, true)
    assert.equal(posts().length, 0)
    assert.ok(document.activeElement === skipBtn)

    const secondEsc = await actKey(skipBtn, 'Escape')
    assert.equal(secondEsc.defaultPrevented, false)
    assert.equal(posts().length, 0)

    await actClick(skipBtn)
    assert.equal(posts().length, 1)
    assert.equal(posts()[0]?.url, '/api/asks/ask-esc-skip/cancel')
  })

  test('ArrowUp/ArrowDown navigate smoothly out of Other custom input without trapping focus', async () => {
    installFetch()
    const customAsk = qAsk('ask-other-arrows', 'Other Arrow Navigation', [
      {
        name: 'tool',
        label: 'Tool',
        type: 'choice',
        required: true,
        options: [
          { value: 'vite', label: 'Vite' },
          { value: 'esbuild', label: 'esbuild' },
        ],
        allowCustom: true,
      },
    ])
    await renderAskDock(makeStore({ pendingAsks: [customAsk] }), 1)
    const card = document.querySelector<HTMLFormElement>('form.ask-dock')!
    const radios = radiosIn(card)

    await actKey(radios[0], '3')
    const input1 = card.querySelector<HTMLInputElement>('.ask-dock-choice-custom input.input')!
    assert.ok(document.activeElement === input1)

    const upEmpty = await actKey(input1, 'ArrowUp')
    assert.equal(upEmpty.defaultPrevented, true)
    assert.ok(document.activeElement === radios[1])
    assert.equal(radios[1]?.getAttribute('aria-checked'), 'true')
    assert.ok(card.querySelector('.ask-dock-choice-custom') === null)

    await actKey(radios[1], '3')
    const input2 = card.querySelector<HTMLInputElement>('.ask-dock-choice-custom input.input')!
    await actType(input2, 'rolldown')
    const upFilled = await actKey(input2, 'ArrowUp')
    assert.equal(upFilled.defaultPrevented, true)
    assert.ok(document.activeElement === radios[2])
    const retainedInput = card.querySelector<HTMLInputElement>('.ask-dock-choice-custom input.input')!
    assert.equal(retainedInput.value, 'rolldown')

    retainedInput.focus()
    const downEv = await actKey(retainedInput, 'ArrowDown')
    assert.equal(downEv.defaultPrevented, true)
    assert.ok(document.activeElement === radios[0])
    assert.equal(radios[0]?.getAttribute('aria-checked'), 'true')
  })

  test('multi-question stepper switches questions via ArrowLeft/ArrowRight', async () => {
    installFetch()
    const stepAsk = qAsk('ask-stepper-lr', 'Stepper L/R', [
      {
        name: 'one',
        label: 'Question 1',
        type: 'choice',
        required: true,
        options: [
          { value: 'a', label: 'Alpha' },
          { value: 'b', label: 'Beta' },
        ],
      },
      { name: 'two', label: 'Question 2', type: 'text', required: false },
    ])
    await renderAskDock(makeStore({ pendingAsks: [stepAsk] }), 1)
    const card = document.querySelector<HTMLFormElement>('form.ask-dock')!
    const counter = () => card.querySelector('.ask-dock-step-counter')?.textContent?.trim()
    const panels = [...card.querySelectorAll<HTMLElement>('.ask-dock-step-panel')]
    const step1Radios = radiosIn(panels[0]!)
    assert.equal(counter(), '1 / 2')
    assert.ok(document.activeElement === step1Radios[0])

    const rightEv = await actKey(step1Radios[0], 'ArrowRight')
    assert.equal(rightEv.defaultPrevented, true)
    assert.equal(counter(), '2 / 2')
    const step2Input = panels[1]!.querySelector<HTMLInputElement>('input.input')!
    assert.ok(document.activeElement === step2Input)

    await actKey(step2Input, 'Escape')
    assert.ok(document.activeElement === card)
    const leftEv = await actKey(card, 'ArrowLeft')
    assert.equal(leftEv.defaultPrevented, true)
    assert.equal(counter(), '1 / 2')
    assert.ok(document.activeElement === step1Radios[0])
  })

  test('non-choice confirm Ask supports window ArrowDown entry, ArrowLeft/Right wrap, and 1/2 focus before activation', async () => {
    installFetch()
    const confirmAsk = makeAsk({
      id: 'ask-confirm-kbd',
      kind: 'approval',
      title: 'Confirm Action',
      fields: [{ name: 'approved', label: 'Allow', type: 'confirm', required: true }],
      createdAt: 100,
    })
    await renderAskDock(makeStore({ pendingAsks: [confirmAsk] }), 1)
    const confirmBtns = [...document.querySelectorAll<HTMLButtonElement>('.ask-dock-confirm-actions button')]
    assert.equal(confirmBtns.length, 2)
    assert.ok(document.activeElement === confirmBtns[0])
    assert.match(document.querySelector('.ask-dock-shortcut-hint')?.textContent ?? '', /1 \/ 2/)

    confirmBtns[0]!.blur()
    assert.ok(document.activeElement === document.body)

    await actKey(window, 'ArrowDown')
    assert.ok(document.activeElement === confirmBtns[0])
    assert.equal(posts().length, 0)

    await actKey(confirmBtns[0], 'ArrowLeft')
    assert.ok(document.activeElement === confirmBtns[1])
    await actKey(confirmBtns[1], 'ArrowRight')
    assert.ok(document.activeElement === confirmBtns[0])

    confirmBtns[0]!.blur()
    await actKey(window, '2')
    assert.ok(document.activeElement === confirmBtns[1])
    assert.equal(posts().length, 0)

    await actClick(confirmBtns[1])
    assert.equal(posts().length, 1)
    assert.deepEqual(posts()[0]?.json, { answers: { approved: 'false' } })
  })

  test('resolving last Ask invokes onFocusReturn; when stacked, resolving first auto-focuses second Ask instead', async () => {
    installFetch()
    const mk = (id: string) =>
      qAsk(id, `Ask ${id}`, [
        {
          name: 'pick',
          label: 'Pick',
          type: 'choice',
          required: true,
          options: [
            { value: 'a', label: 'A' },
            { value: 'b', label: 'B' },
          ],
        },
      ])

    let focusReturnCount = 0
    const ask1 = mk('ask-q1')
    const ask2 = mk('ask-q2')
    const store = makeStore({ pendingAsks: [ask1, ask2] })
    await renderAskDock(store, 1, () => {
      focusReturnCount += 1
    })

    const cardsBefore = [...document.querySelectorAll<HTMLFormElement>('form.ask-dock')]
    assert.equal(cardsBefore.length, 2)
    const ask1Radios = radiosIn(cardsBefore[0]!)
    assert.ok(document.activeElement === ask1Radios[0])

    await actClick(ask1Radios[0])
    await settle(10)
    assert.equal(focusReturnCount, 0)

    await act(async () => {
      store.updateLive((prev) => ({ ...prev, pendingAsks: [ask2] }))
    })
    await settle(10)
    const ask2Radios = radiosIn()
    assert.ok(document.activeElement === ask2Radios[0])
    assert.equal(focusReturnCount, 0)

    await actClick(ask2Radios[1])
    await settle(10)
    assert.equal(focusReturnCount, 1)
  })

  test('Escape focuses only Cancel/Skip button even when source badge and terminal snapshot are rendered; IME composition ignores Enter/Escape', async () => {
    const childAskWithSnapshot = makeAsk({
      id: 'ask-child-snap',
      conversationId: 11,
      kind: 'approval',
      title: 'Run shell command',
      description: 'Approval requested.\n```sh\nls -la\n```',
      fields: [{ name: 'note', label: 'Note', type: 'text' }],
      createdAt: 200,
    })
    await renderAskDock(makeStore({ pendingAsks: [childAskWithSnapshot] }), 1)

    const sourceBtn = document.querySelector<HTMLButtonElement>('.ask-dock-source-btn')
    const snapshotBtn = document.querySelector<HTMLButtonElement>('.ask-dock-snapshot-btn')
    const cancelBtn = document.querySelector<HTMLButtonElement>('.ask-dock-actions-left > button')
    const textInput = document.querySelector<HTMLInputElement>('.ask-dock-field input')
    assert.ok(sourceBtn && snapshotBtn && cancelBtn && textInput)

    installFetch()
    textInput.focus()
    await actKey(textInput, 'Enter', { keyCode: 229 })
    assert.equal(posts().length, 0)

    sourceBtn.focus()
    await actKey(sourceBtn, 'Escape')
    assert.ok(document.activeElement === cancelBtn)
    assert.ok(document.activeElement !== sourceBtn && document.activeElement !== snapshotBtn)
  })

  test('AskCard reports dirty state to conversation form bridge on unsubmitted edits and clears on unmount', async () => {
    const { getComposerDirtySummary } = await import('../src/conversation/composer-dirty.js')
    const draftAsk = qAsk('ask-dirty-bridge', 'Provide note', [{
      name: 'note',
      label: 'Note',
      type: 'text',
      required: true,
    }], {
      createdAt: 300,
    })
    await renderAskDock(makeStore({ pendingAsks: [draftAsk] }), 1)
    assert.equal(getComposerDirtySummary().anyDirty, false)

    const input = document.querySelector<HTMLInputElement>('.ask-dock-field input')!
    assert.ok(input !== null)
    await actType(input, 'halfway typed answer')
    await act(async () => {
      input.blur()
    })
    assert.deepEqual(getComposerDirtySummary(), { anyDirty: true, conversationIds: [1], hasUnscopedDirty: false })

    await actType(input, '')
    assert.equal(getComposerDirtySummary().anyDirty, false)
  })

  test('select-field AskCard auto-focuses .helmx-select-trigger combobox on mount', async () => {
    installFetch()
    const selectAsk = makeAsk({
      id: 'ask-select-focus',
      kind: 'approval',
      title: 'Choose region',
      fields: [
        {
          name: 'region',
          label: 'Region',
          type: 'select',
          required: true,
          options: [
            { value: 'us', label: 'US' },
            { value: 'eu', label: 'EU' },
          ],
        },
      ],
      createdAt: 400,
    })
    await renderAskDock(makeStore({ pendingAsks: [selectAsk] }), 1)
    const selectTrigger = document.querySelector<HTMLButtonElement>('.ask-dock .helmx-select-trigger')
    assert.ok(selectTrigger !== null && document.activeElement === selectTrigger)
  })

  test('AskDock stamps data-ask-count when multiple asks stack and AskCard surfaces localized CAS conflict guidance', async () => {
    fetchStub?.restore()
    fetchStub = stubFetchJson(
      [
        {
          match: '/api/asks/ask-root/answer',
          method: 'POST',
          respond: () => jsonOk({ error: { code: 'ask_state_conflict', message: 'stale seq' } }, 409),
        },
      ],
      { fallback: [] },
    )
    await renderAskDock(makeStore({ locale: 'zh-CN' }), 1)
    const stack = document.querySelector<HTMLElement>('.ask-dock-stack')
    assert.ok(stack !== null && stack.getAttribute('data-ask-count') === '3')

    const firstCard = document.querySelectorAll('.ask-dock')[0]!
    await actType(firstCard.querySelector<HTMLInputElement>('input.input'), 'ok')
    await actClick(firstCard.querySelector<HTMLButtonElement>('.ask-dock-submit-btn'))
    await settle(10)

    const callout = firstCard.querySelector('.callout.callout-error')
    assert.ok(callout !== null && (callout.textContent ?? '').includes('stale seq'))
    assert.ok((callout.textContent ?? '').includes('审批状态已变更或在别处处理'))
    assert.equal(firstCard.querySelector<HTMLButtonElement>('.ask-dock-submit-btn')?.disabled, true)
    assert.equal(firstCard.querySelector<HTMLButtonElement>('.ask-dock-cancel-btn')?.disabled, false)
  })
})
