/**
 * DOM interaction tests for the interactive template slot composer, starters,
 * slash/plus menus, model preset scoping, and history-edit integration.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ConversationSummary, Profile, PromptTemplate } from '@helmx/protocol'
import {
  actClick,
  actKey,
  actType,
  buttonByText,
  ensureHappyDom,
  flushMacrotask,
  mockMatchMedia,
  mountDomRoot,
  resetHappyDom,
  typeIntoControl,
  waitForCondition,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { withFetchJson } from './helpers/fetch-stub.js'
import { makeConversation, makeTestStore, stubStoreActions, type TestStoreOverrides } from './helpers/fixtures.js'
import { conversationsApi, assetsApi } from '../src/lib/api.js'
import { getStandbyDraft, resetStandbyDrafts, standbyDraftKey, updateStandbyDraft } from '../src/conversation/standby-model.js'
import { resetRecoverableDrafts } from '../src/conversation/composer-send/recoverable-draft.js'
import {
  appendComposerText,
  findVisibleComposerEditor,
  readComposerText,
  setComposerSelection,
  setComposerText,
  typeComposerText,
  waitForComposerEditor,
} from './helpers/composer-editor-harness.js'

ensureHappyDom()

const { ModelPickerControl } = await import('@helmx/plugin-client')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { AgentStandbyPane } = await import('../src/conversation/AgentStandbyPane.js')
const { Composer } = await import('../src/conversation/Composer.js')
const { ConversationWindowStage } = await import('../src/conversation/ConversationWindowStage.js')
const { ProfileDetailDrawer } = await import('../src/profiles/ProfileDetailDrawer.js')
const { TemplateDetailDrawer } = await import('../src/profiles/TemplateDetailDrawer.js')

const e = React.createElement
const EMOJI_REGEX = /[\u{1F300}-\u{1F9FF}][\u{2600}-\u{26FF}]?[\u{2700}-\u{27BF}]?/u

const defaultModels = [{ id: 'openai/gpt-5', provider: 'openai', modelId: 'gpt-5', available: true, thinkingLevels: ['off', 'high'] }]
const twoModels = [...defaultModels, { id: 'anthropic/claude-sonnet-4', provider: 'anthropic', modelId: 'claude-sonnet-4', available: true, thinkingLevels: ['off', 'high'] }]

const notesProfile: Profile = {
  id: 'notes', name: 'Notes', tags: [],
  starters: [
    { label: '纯文本引导', prompt: '你好，帮我总结今天的工作。' },
    { label: '剪藏摘录', prompt: '提炼以下内容要点存入 inbox（出处：{{出处=无}}）：\n{{原文内容}}' },
    { label: '整理笔记', prompt: '扫描 inbox 最近 {{范围:7天|14天|30天}} 的笔记，围绕 {{关注方向=全部主题}} 给出合并归档建议。' },
    { label: '双槽联动', prompt: '为 {{模块}} 补齐测试，重点验证 {{模块}} 的边界，备注 {{备注?}}' },
  ],
}

const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}) =>
  makeConversation(id, { title: `conv-${id}`, profileId: 'notes', cwd: '/work', model: 'openai/gpt-5', thinkingLevel: 'off', createdAt: id, updatedAt: id, ...overrides })

const createdStores: Array<ReturnType<typeof makeTestStore>> = []
let mounted: MountedDomRoot | undefined

function makeStore(overrides: TestStoreOverrides = {}) {
  const store = makeTestStore({
    profiles: [notesProfile], models: defaultModels, modelDefaults: { defaultModel: 'openai/gpt-5' },
    nodes: [{ id: 'local', kind: 'local', online: true }], primaryTarget: { kind: 'agent', profileId: 'notes' },
    rightTarget: null, focusedPanel: 'primary', ...overrides,
  })
  createdStores.push(store)
  return store
}

const makeConvStore = (conv: ConversationSummary, overrides: TestStoreOverrides = {}) =>
  makeStore({ conversations: [conv], conversationDetails: { [conv.id]: { ...conv, entries: [] } }, primaryTarget: { kind: 'conversation', conversationId: conv.id }, ...overrides })

const stubMatchMediaFalse = () => { mockMatchMedia(false) }
const openPlusMenu = (panel: 'primary' | 'split' = 'primary') =>
  act(async () => { window.dispatchEvent(new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-plus-menu', panel } })) })

/** `+` → "Prompt templates": the single template entry opens a searchable picker over the `/` menu's template items. */
const openTemplatePicker = async () => {
  await openPlusMenu()
  const entry = document.body.querySelector<HTMLElement>('.composer-plus-menu-templates-item[role="menuitem"]')
  assert.ok(entry !== null, 'plus menu must expose one Prompt templates entry')
  await actClick(entry)
  await flushMacrotask(0)
  const layer = document.body.querySelector<HTMLElement>('.composer-template-popover')
  assert.ok(layer !== null && document.body.querySelector('.composer-plus-menu') === null, 'template picker popover must replace the plus menu')
  assert.match(layer.getAttribute('aria-label') ?? '', /^(Prompt templates|提示模板)$/)
  return layer
}
const pickerSearch = (layer: HTMLElement): HTMLInputElement => layer.querySelector<HTMLInputElement>('.helmx-completion-search input')!
const templateOptionLabels = (layer: HTMLElement) => [...layer.querySelectorAll<HTMLElement>('[role="option"] .popover-item-label')].map((el) => el.textContent ?? '')
const pickTemplate = async (layer: HTMLElement, label: string) => {
  const opt = [...layer.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => (el.textContent ?? '').includes(label))
  assert.ok(opt !== undefined, `template option ${label}`)
  await actClick(opt)
  await flushMacrotask(20)
}

function dispatchKey(target: HTMLElement, key: string, opts: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; isComposing?: boolean; keyCode?: number } = {}): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', { key, shiftKey: opts.shiftKey ?? false, ctrlKey: opts.ctrlKey ?? false, metaKey: opts.metaKey ?? false, altKey: opts.altKey ?? false, bubbles: true, cancelable: true })
  if (opts.isComposing) Object.defineProperty(ev, 'isComposing', { value: true })
  if (opts.keyCode !== undefined) Object.defineProperty(ev, 'keyCode', { value: opts.keyCode })
  target.dispatchEvent(ev)
  return ev
}

function dispatchPasteText(target: HTMLElement, text: string): Event {
  const ev = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(ev, 'clipboardData', { value: { files: [], getData: (t: string) => (t === 'text/plain' || t === 'text' ? text : '') } })
  target.dispatchEvent(ev)
  return ev
}

interface ConvApiSpy {
  createdInits: Array<Record<string, unknown>>
  patched: Array<{ id: number; body: Record<string, unknown> }>
  submitted: Array<{ id: number; payload: Record<string, unknown> }>
}

async function withConvApiStub<T>(opts: { createId?: number; submissionIdPrefix?: string } = {}, fn: (spy: ConvApiSpy) => Promise<T>): Promise<T> {
  const spy: ConvApiSpy = { createdInits: [], patched: [], submitted: [] }
  const { create: origCreate, patch: origPatch, submitInput: origSubmit, rewrite: origRewrite } = conversationsApi
  const createId = opts.createId ?? 99
  const prefix = opts.submissionIdPrefix ?? 's'
  conversationsApi.create = (async (init: Record<string, unknown> = {}) => { spy.createdInits.push(init); return makeConv(createId, { model: String(init.model ?? 'openai/gpt-5') }) }) as unknown as typeof conversationsApi.create
  conversationsApi.patch = (async (id: number, body: Record<string, unknown>) => { spy.patched.push({ id, body }); return makeConv(id) }) as unknown as typeof conversationsApi.patch
  conversationsApi.submitInput = (async (id: number, payload: Record<string, unknown>) => { spy.submitted.push({ id, payload }); return { submissionId: `${prefix}-${spy.submitted.length}` } }) as unknown as typeof conversationsApi.submitInput
  conversationsApi.rewrite = conversationsApi.submitInput
  try { return await fn(spy) } finally {
    conversationsApi.create = origCreate
    conversationsApi.patch = origPatch
    conversationsApi.submitInput = origSubmit
    conversationsApi.rewrite = origRewrite
  }
}

const mountStandby = async (store: ReturnType<typeof makeStore>, profileId = 'notes') => {
  mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, e(AgentStandbyPane, { profileId })))
  return mounted
}

const mountComposer = async (store: ReturnType<typeof makeStore>, conversation: ConversationSummary, extraProps: Record<string, unknown> = {}) => {
  mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, e(Composer, { conversation, prefill: null, ...extraProps })))
  return mounted
}

async function typeSlash(ta: HTMLTextAreaElement, text: string): Promise<HTMLElement[]> {
  await act(async () => { setComposerText(ta, text); setComposerSelection(ta, text.length) })
  return [...document.body.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]')]
}

describe('TemplateSlotComposer & starter integration', () => {
  afterEach(() => {
    mounted?.unmount()
    mounted = undefined
    while (createdStores.length > 0) createdStores.pop()!.dispose()
    resetStandbyDrafts()
    resetRecoverableDrafts()
    resetHappyDom()
  })

  test('StandbyIntro: freeform no-hijack, template vs plain starters, duplicate slot sync, remount persistence, and inline->multiline upgrade', async () => {
    stubMatchMediaFalse()
    const store = makeStore()
    const m = await mountStandby(store)
    const ta = await waitForComposerEditor(m.host)

    // Freeform {{...}} never hijacks into template mode
    await typeComposerText(ta, '部署 ${{ secrets.TOKEN }} 和 {{ .Values.tag }} 以及 {{手动输入}}')
    assert.ok(m.host.querySelector('[data-template-slot-composer]') === null && findVisibleComposerEditor(m.host) === ta)
    assert.equal(readComposerText(ta), '部署 ${{ secrets.TOKEN }} 和 {{ .Values.tag }} 以及 {{手动输入}}')
    const key = standbyDraftKey({ panel: 'primary', profileId: 'notes' })
    assert.equal(getStandbyDraft(key).templateSession, undefined)
    await typeComposerText(ta, '')

    // Hero/starters/intro DOM order, badges, zero emoji
    const hero = m.host.querySelector<HTMLElement>('.agent-standby-hero')!
    const heading = m.host.querySelector<HTMLElement>('.agent-standby-heading')!
    const starters = m.host.querySelector<HTMLElement>('.agent-standby-starters')!
    const intro = m.host.querySelector<HTMLElement>('.agent-standby-intro')!
    assert.ok(hero.contains(heading) && hero.contains(starters))
    assert.ok((heading.compareDocumentPosition(starters) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)
    assert.ok((starters.compareDocumentPosition(intro) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)
    const starterBtns = [...m.host.querySelectorAll<HTMLButtonElement>('.timeline-starter-btn')]
    assert.deepEqual(starterBtns.map((b) => b.getAttribute('data-template-slots')), [null, '2', '2', '2'])
    assert.ok(m.host.querySelector('.timeline-starter-slot-count') === null)
    assert.match(starterBtns[1]!.title, /2 slots|2 个变量/)
    assert.doesNotMatch(m.host.innerHTML, EMOJI_REGEX)

    // Plain starter -> plain textarea; template starter -> duplicate slot sync & remount persistence
    await actClick(starterBtns[0])
    assert.ok(m.host.querySelector('[data-template-slot-composer]') === null)
    assert.equal(readComposerText(findVisibleComposerEditor(m.host)!), '你好，帮我总结今天的工作。')
    await typeComposerText(findVisibleComposerEditor(m.host)!, '')
    await actClick(starterBtns[3])

    const editor = m.host.querySelector<HTMLElement>('[data-template-slot-composer]')!
    assert.ok(editor !== null && m.host.querySelector('select') === null)
    const modInputs = [...editor.querySelectorAll<HTMLInputElement>('input[data-slot-name="模块"]')]
    assert.equal(modInputs.length, 2)
    assert.ok(document.activeElement === modInputs[0])
    await actType(modInputs[0], 'auth-guard')
    assert.equal(modInputs[1]!.value, 'auth-guard')
    assert.equal(getStandbyDraft(key).text, '为 auth-guard 补齐测试，重点验证 auth-guard 的边界，备注 ')
    assert.deepEqual(getStandbyDraft(key).templateSession?.values, { 模块: 'auth-guard', 备注: '' })

    m.unmount()
    const m2 = await mountStandby(store)
    assert.deepEqual([...m2.host.querySelectorAll<HTMLInputElement>('input[data-slot-name="模块"]')].map((i) => i.value), ['auth-guard', 'auth-guard'])

    // Inline <input> upgrades dynamically to <textarea> on multiline paste & Shift+Enter
    const modInput2 = m2.host.querySelector<HTMLInputElement>('input[data-slot-name="模块"]')!
    await actType(modInput2, '')
    await act(async () => { dispatchPasteText(modInput2, '第一行\r\n第二行\n第三行') })
    const upgraded = [...m2.host.querySelectorAll<HTMLTextAreaElement>('textarea[data-slot-name="模块"]')]
    assert.ok(upgraded.length === 2 && upgraded[0]!.value === '第一行\n第二行\n第三行' && document.activeElement === upgraded[0])
    assert.ok(getStandbyDraft(key).text.includes('第一行\n第二行\n第三行'))

    const noteInput = m2.host.querySelector<HTMLInputElement>('input[data-slot-name="备注"]')!
    await act(async () => { typeIntoControl(noteInput, '首行'); noteInput.setSelectionRange(2, 2); dispatchKey(noteInput, 'Enter', { shiftKey: true }) })
    const upgradedNote = m2.host.querySelector<HTMLTextAreaElement>('textarea[data-slot-name="备注"]')!
    assert.ok(upgradedNote !== null && document.activeElement === upgradedNote && upgradedNote.value === '首行\n')
  })

  test('Tab/Shift+Tab cycling, required validation, IME guards, Esc unwrap/clear, Radix Select enum, and valid submit', async () => {
    stubMatchMediaFalse()
    await withConvApiStub({ createId: 99 }, async ({ submitted }) => {
      const m = await mountStandby(makeStore())
      const starterBtns = m.host.querySelectorAll<HTMLButtonElement>('.timeline-starter-btn')
      await actClick(starterBtns[1])

      const sourceInput = m.host.querySelector<HTMLInputElement>('input[data-slot-name="出处"]')!
      const contentTa = m.host.querySelector<HTMLTextAreaElement>('textarea[data-slot-name="原文内容"]')!
      assert.ok(sourceInput.value === '无' && document.activeElement === contentTa)

      assert.equal((await actKey(contentTa, 'Tab')).defaultPrevented, false)
      assert.ok(document.activeElement === contentTa)
      await actKey(contentTa, 'Tab', { shiftKey: true })
      assert.ok(document.activeElement === sourceInput)
      assert.equal((await actKey(sourceInput, 'Tab', { shiftKey: true })).defaultPrevented, false)
      assert.ok(document.activeElement === sourceInput)
      await actKey(sourceInput, 'Tab')
      assert.ok(document.activeElement === contentTa)

      sourceInput.focus()
      await act(async () => { window.dispatchEvent(new CustomEvent('helmx:shortcut', { detail: { action: 'focus-composer', panel: 'primary' } })) })
      assert.ok(document.activeElement === contentTa)

      await actKey(sourceInput, 'Enter')
      await flushMacrotask(0)
      assert.ok(submitted.length === 0 && document.activeElement === contentTa && contentTa.getAttribute('aria-invalid') === 'true' && m.host.querySelector('.template-slot-error[role="alert"]') !== null)

      await actClick(m.host.querySelector<HTMLButtonElement>('button.btn-send'))
      await flushMacrotask(0)
      assert.ok(submitted.length === 0 && document.activeElement === contentTa)

      await actType(contentTa, '第一条要点\n第二条要点')
      assert.equal(contentTa.getAttribute('aria-invalid'), null)
      await actKey(contentTa, 'Enter')
      await flushMacrotask(10)
      assert.deepEqual([submitted.length, submitted[0]!.payload.text], [1, '提炼以下内容要点存入 inbox（出处：无）：\n第一条要点\n第二条要点'])

      // IME guards + Esc dropdown/clear/unwrap + Radix Select + Edit/Clear buttons
      const organizeBtn = m.host.querySelectorAll<HTMLButtonElement>('.timeline-starter-btn')[2]!
      await actClick(organizeBtn)
      const selectTrigger = m.host.querySelector<HTMLButtonElement>('.template-slot-enum .helmx-select-trigger')!
      const focusInput = m.host.querySelector<HTMLInputElement>('input[data-slot-name="关注方向"]')!
      assert.ok(selectTrigger !== null && m.host.querySelector('select') === null && document.activeElement === selectTrigger)

      await act(async () => {
        dispatchKey(focusInput, 'Enter', { isComposing: true })
        dispatchKey(focusInput, 'Escape', { isComposing: true })
        dispatchKey(focusInput, 'Tab', { keyCode: 229 })
      })
      assert.equal(submitted.length, 1)
      assert.ok(m.host.querySelector('[data-template-slot-composer]') !== null)

      await actClick(selectTrigger)
      assert.equal(selectTrigger.getAttribute('aria-expanded'), 'true')
      await actKey(selectTrigger, 'Escape')
      assert.ok(selectTrigger.getAttribute('aria-expanded') === 'false' && m.host.querySelector('[data-template-slot-composer]') !== null)

      await actKey(focusInput, 'Escape')
      assert.ok(m.host.querySelector('[data-template-slot-composer]') === null)
      assert.equal(readComposerText(await waitForComposerEditor(m.host)), '')

      await actClick(organizeBtn)
      const focusInput2 = m.host.querySelector<HTMLInputElement>('input[data-slot-name="关注方向"]')!
      await actType(focusInput2, '架构演进')
      await actKey(focusInput2, 'Escape')
      const unwrappedTa = await waitForComposerEditor(m.host)
      assert.ok(m.host.querySelector('[data-template-slot-composer]') === null && document.activeElement === unwrappedTa)
      assert.equal(readComposerText(unwrappedTa), '扫描 inbox 最近 7天 的笔记，围绕 架构演进 给出合并归档建议。')

      await typeComposerText(unwrappedTa, '')
      await actClick(organizeBtn)
      await actClick(m.host.querySelector<HTMLButtonElement>('.template-slot-enum .helmx-select-trigger'))
      const options = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')]
      assert.equal(options.length, 3)
      await actClick(options[1])
      const key = standbyDraftKey({ panel: 'primary', profileId: 'notes' })
      assert.equal(getStandbyDraft(key).text, '扫描 inbox 最近 14天 的笔记，围绕 全部主题 给出合并归档建议。')

      await actClick(m.host.querySelector<HTMLButtonElement>('.template-slot-edit-btn'))
      const editedTa = await waitForComposerEditor(m.host)
      assert.ok(m.host.querySelector('[data-template-slot-composer]') === null)
      assert.equal(readComposerText(editedTa), '扫描 inbox 最近 14天 的笔记，围绕 全部主题 给出合并归档建议。')

      await typeComposerText(editedTa, '')
      await actClick(organizeBtn)
      await actClick(m.host.querySelector<HTMLButtonElement>('.template-slot-clear-btn'))
      assert.ok(m.host.querySelector('[data-template-slot-composer]') === null && getStandbyDraft(key).text === '' && getStandbyDraft(key).templateSession === undefined)
    })
  })

  test('Composer `+` menu single template entry over the `/` source, caret-safe `/` trigger, Mod+Enter queue send, and ConversationWindowStage keepalive', async () => {
    stubMatchMediaFalse()
    await withConvApiStub({}, async ({ submitted }) => {
      const conv = makeConv(11, { status: 'working' })
      const store = makeConvStore(conv, { templates: [{ id: 'daily-summary', label: '每日总结', prompt: '总结今天的工作进展' }] })
      const m = await mountComposer(store, conv)
      assert.ok(m.host.querySelector('.composer-plus-trigger') !== null)

      // `+` menu: one "Prompt templates" entry, no second long directory next to `/`; manage entry stays
      await openPlusMenu()
      const menuRoot = document.body.querySelector<HTMLElement>('.composer-plus-menu')!
      assert.ok(menuRoot.querySelector('.composer-plus-menu-templates-scroll') === null && menuRoot.querySelector('.composer-plus-menu-templates-item[role="menuitem"]') !== null && menuRoot.querySelector('.composer-plus-menu-manage-item[role="menuitem"]') !== null)
      assert.ok(![...menuRoot.querySelectorAll<HTMLElement>('[role="menuitem"]')].some((el) => (el.textContent ?? '').includes('每日总结')))
      const slashItem = menuRoot.querySelector<HTMLElement>('.composer-plus-menu-slash-item[role="menuitem"]')!
      assert.equal(slashItem.getAttribute('aria-disabled'), null)

      // "Commands (/)" inserts `/` at the caret on an empty draft and never replaces an existing draft
      const ta = await waitForComposerEditor(m.host)
      await actClick(slashItem)
      await flushMacrotask(0)
      assert.ok(document.body.querySelector('.composer-plus-menu') === null && readComposerText(ta) === '/' && document.activeElement === ta && document.body.querySelector('.composer-completion-popover') !== null)
      await act(async () => { appendComposerText(ta, 'a') })
      assert.equal(readComposerText(ta), '/a')
      await act(async () => { dispatchKey(ta, 'Escape'); setComposerText(ta, 'existing draft'); setComposerSelection(ta, 15) })
      await openPlusMenu()
      await actClick(document.body.querySelector<HTMLElement>('.composer-plus-menu-slash-item[role="menuitem"]'))
      await flushMacrotask(0)
      assert.equal(readComposerText(ta), 'existing draft /')
      await actKey(ta, 'Escape')

      // "Prompt templates" opens a searchable picker over the `/` menu's template items (profile starters, then global) without touching the draft
      const picker = await openTemplatePicker()
      assert.equal(readComposerText(ta), 'existing draft /')
      assert.ok(document.activeElement === pickerSearch(picker))
      assert.deepEqual(templateOptionLabels(picker), ['纯文本引导', '剪藏摘录', '整理笔记', '双槽联动', '每日总结'])
      assert.deepEqual([...picker.querySelectorAll<HTMLElement>('.popover-item-badge')].map((b) => b.textContent), ['Profile', 'Profile', 'Profile', 'Profile', 'Global'])
      assert.ok(picker.querySelector('[role="option"][data-active="true"] .popover-item-label')?.textContent === '纯文本引导')
      // Search narrows the list; the two-stage Esc clears the query, then closes and hands focus back to the editor with the draft intact
      await actType(pickerSearch(picker), '每日')
      assert.deepEqual(templateOptionLabels(picker), ['每日总结'])
      await actKey(pickerSearch(picker), 'Escape')
      assert.equal(pickerSearch(picker).value, '')
      await actKey(pickerSearch(picker), 'Escape')
      await flushMacrotask(0)
      assert.ok(document.body.querySelector('.composer-template-popover') === null && document.activeElement === ta && readComposerText(ta) === 'existing draft /')
      // A slotted template with other text in the draft is rejected: text and caret stay exactly as they were
      await pickTemplate(await openTemplatePicker(), '整理笔记')
      assert.ok(readComposerText(ta) === 'existing draft /' && document.activeElement === ta && store.getNotices().length === 1 && store.getNotices()[0]!.level === 'warning')
      assert.match(String(store.getNotices()[0]!.title), /Clear or select existing text before opening a template with variables/)
      // A plain template is inserted at the caret; the pick never rewrites text the user typed
      await pickTemplate(await openTemplatePicker(), '每日总结')
      assert.equal(readComposerText(ta), 'existing draft /总结今天的工作进展')

      // Partial selection: Esc keeps text + selection; a slotted pick is rejected without touching them; a plain pick replaces only the selection
      await act(async () => { setComposerText(ta, 'keep head keep tail'); setComposerSelection(ta, 5, 9) })
      const selPicker = await openTemplatePicker()
      assert.equal(readComposerText(ta), 'keep head keep tail')
      await actKey(pickerSearch(selPicker), 'Escape')
      await flushMacrotask(0)
      assert.deepEqual([readComposerText(ta), ta.selectionStart, ta.selectionEnd], ['keep head keep tail', 5, 9])
      assert.ok(document.activeElement === ta)
      await pickTemplate(await openTemplatePicker(), '整理笔记')
      assert.ok(readComposerText(ta) === 'keep head keep tail' && ta.selectionStart === 5 && ta.selectionEnd === 9 && document.activeElement === ta)
      // Identical warnings are de-duplicated by the notice store, so the same explanation stays on screen once
      assert.deepEqual(store.getNotices().map((n) => n.level), ['warning'])
      await pickTemplate(await openTemplatePicker(), '每日总结')
      assert.equal(readComposerText(ta), 'keep 总结今天的工作进展 keep tail')
      await waitForCondition(() => ta.selectionStart === 14 && ta.selectionEnd === 14)

      // Clean draft → slotted template from the picker opens the slot editor; the apply logic owns focus (first empty slot), the picker never takes it back
      await typeComposerText(ta, '')
      await pickTemplate(await openTemplatePicker(), '剪藏摘录')
      const contentSlot = m.host.querySelector<HTMLTextAreaElement>('textarea[data-slot-name="原文内容"]')
      assert.ok(contentSlot !== null && document.activeElement === contentSlot)
      await actClick(m.host.querySelector<HTMLButtonElement>('.template-slot-clear-btn')); await flushMacrotask(10)
      assert.ok(readComposerText(await waitForComposerEditor(m.host)) === '')
      // While a template session is open `+` hides text triggers and templates but keeps manage
      await pickTemplate(await openTemplatePicker(), '整理笔记')
      assert.ok(m.host.querySelector('[data-template-slot-composer]') !== null)
      await openPlusMenu()
      assert.ok(document.body.querySelector('.composer-plus-menu-templates-item') === null && document.body.querySelector('.composer-plus-menu-mention-item') === null && document.body.querySelector('.composer-plus-menu-slash-item') === null)
      assert.ok(document.body.querySelector('.composer-plus-menu-manage-item[role="menuitem"]') !== null)
      await actKey(document.body.querySelector<HTMLElement>('.composer-plus-menu')!, 'Escape'); await flushMacrotask(0)
      assert.ok(m.host.querySelector('[data-template-slot-composer]') !== null)

      const focusInput = m.host.querySelector<HTMLInputElement>('input[data-slot-name="关注方向"]')!
      await actType(focusInput, '前端体验')
      await actKey(focusInput, 'Enter', { ctrlKey: true })
      await flushMacrotask(10)
      assert.deepEqual([submitted.length, submitted[0]!.id, submitted[0]!.payload.whenBusy, submitted[0]!.payload.text],
        [1, 11, 'followUp', '扫描 inbox 最近 7天 的笔记，围绕 前端体验 给出合并归档建议。'])
      m.unmount()
    })

    // ConversationWindowStage preserves active template slot session across A -> B -> A
    const [convA, convB] = [makeConv(21, { title: 'conv-A' }), makeConv(22, { title: 'conv-B' })]
    const stageStore = makeStore({ conversations: [convA, convB], conversationDetails: { 21: { ...convA, entries: [] }, 22: { ...convB, entries: [] } }, primaryTarget: { kind: 'conversation', conversationId: 21 } })
    let setActiveId!: (id: number) => void
    function StageHarness() {
      const [activeId, setId] = React.useState(21)
      setActiveId = setId
      return e(ConversationWindowStage, { activeConversationId: activeId })
    }
    mounted = await mountDomRoot(e(HostStoreProviders, { value: stageStore }, e(StageHarness)))
    const paneA = mounted.host.querySelector<HTMLElement>('.helmx-pane')!
    await actClick(paneA.querySelectorAll<HTMLButtonElement>('.timeline-starter-btn')[1])
    await actType(paneA.querySelector<HTMLInputElement>('input[data-slot-name="出处"]'), 'RFC-42')
    await actType(paneA.querySelector<HTMLTextAreaElement>('textarea[data-slot-name="原文内容"]'), '重要结论')
    await act(async () => { setActiveId(22) })
    await act(async () => { setActiveId(21) })
    assert.deepEqual([paneA.querySelector<HTMLInputElement>('input[data-slot-name="出处"]')?.value, paneA.querySelector<HTMLTextAreaElement>('textarea[data-slot-name="原文内容"]')?.value], ['RFC-42', '重要结论'])
  })

  test('SchemaFieldControl @directory/@file/@model/@node/@profile forwarding, bilingual ProfileStartersCard, ModelPickerControl presetScopeMode, and TemplateDetailDrawer', async () => {
    stubMatchMediaFalse()
    // Bilingual ProfileStartersCard SSR syntax hint
    const renderProfile = (locale: 'en' | 'zh-CN') =>
      renderToStaticMarkup(e(HostStoreProviders, { value: makeStore({ locale }) }, e(ProfileDetailDrawer, { profile: notesProfile, isNew: false, open: true, inline: true, onClose: () => {} })))
    const enHtml = renderProfile('en')
    for (const pat of [/profile-starters-syntax-hint/, /\{\{name\}\}/, /\{\{name=default\}\}/, /\{\{name:a\|b\}\}/, /\{\{name\?\}\}/]) assert.match(enHtml, pat)
    const zhHtml = renderProfile('zh-CN')
    for (const pat of [/支持交互填空变量/, /\{\{名称\}\}/, /@directory/]) assert.match(zhHtml, pat)
    assert.doesNotMatch(enHtml, EMOJI_REGEX)
    assert.doesNotMatch(zhHtml, EMOJI_REGEX)

    // SchemaFieldControl formats + browseNodeId forwarding
    await withFetchJson({ '/api/nodes/gpu-box/dirs*': { nodeId: 'gpu-box', path: '/srv', parent: '/', entries: [{ name: 'repo', path: '/srv/repo', kind: 'directory' }] } }, async ({ calls }) => {
      const remoteProfile: Profile = {
        id: 'ops', name: 'Ops', nodeId: 'gpu-box', tags: [],
        starters: [{ label: '远端目录评审', prompt: '检查 {{目录@directory}} 与 {{配置@file?}}，使用 {{模型@model=openai/gpt-5}} 在 {{节点@node}} 由 {{角色@profile}} 执行' }],
      }
      const conv = makeConv(31, { profileId: 'ops', nodeId: 'gpu-box', cwd: '/srv' })
      const store = makeConvStore(conv, { profiles: [remoteProfile, notesProfile], nodes: [{ id: 'local', kind: 'local', online: true }, { id: 'gpu-box', kind: 'byom', online: true }] })
      const m = await mountComposer(store, conv)
      await pickTemplate(await openTemplatePicker(), '远端目录评审')
      const editor = m.host.querySelector<HTMLElement>('[data-template-slot-composer]')!
      assert.ok(editor !== null && editor.querySelector('select') === null)
      for (const fmt of ['directory', 'file', 'model', 'node', 'profile']) assert.ok(editor.querySelector(`[data-slot-format="${fmt}"]`) !== null)
      await actClick(editor.querySelector<HTMLButtonElement>('[data-slot-format="directory"] button[aria-label*="Browse"], [data-slot-format="directory"] button[aria-label*="浏览"]'))
      await flushMacrotask(10)
      assert.ok(calls.some((c) => c.url.includes('/api/nodes/gpu-box/dirs')))
      m.unmount()
    }, { fallback: {} })

    // ModelPickerControl presetScopeMode
    const zhStore = makeStore({ locale: 'zh-CN', models: twoModels })
    const applied: Array<[string, string | null]> = []
    let resetCount = 0
    function PickerHarness() {
      const [scope, setScope] = React.useState<'nextTurn' | 'session'>('nextTurn')
      const [model, setModel] = React.useState('openai/gpt-5')
      return e(ModelPickerControl, {
        variant: 'field', effectiveModel: model, activeThinkingLevel: 'high', presetScopeMode: { scope, onScopeChange: setScope }, resetLabel: '不预设模型',
        copy: { defaultModeLabel: '会话', nextTurnModeLabel: '临时', tempOverrideBadge: '临时', sessionPresetBadge: '会话', nextTurnModeHint: '仅对下一条消息生效', sessionModeHint: '切换会话模型，后续多轮持续生效' },
        onApply: (m, l) => { applied.push([m, l]); setModel(m) }, onResetDefault: () => { resetCount += 1; setModel('') },
      })
    }
    mounted = await mountDomRoot(e(HostStoreProviders, { value: zhStore }, e(PickerHarness)))
    const trigger = mounted.host.querySelector<HTMLButtonElement>('button[role="combobox"]')!
    assert.match(trigger.textContent ?? '', /gpt-5.*临时/s)
    assert.ok(mounted.host.querySelector('.composer-model-next-turn-clear') === null)
    await actClick(trigger)
    const pop = document.body.querySelector<HTMLElement>('.composer-model-popover')!
    assert.ok(pop.querySelector('.composer-model-reset') !== null && /仅对下一条消息生效/.test(pop.textContent ?? ''))
    await actClick([...pop.querySelectorAll<HTMLButtonElement>('[role="radio"], button')].find((b) => b.textContent?.trim() === '会话'))
    assert.ok(/会话/.test(trigger.textContent ?? '') && applied.length === 0 && pop.querySelector('.composer-model-reset') !== null && /切换会话模型/.test(pop.textContent ?? ''))
    await actClick(pop.querySelector<HTMLButtonElement>('.composer-model-reset'))
    assert.equal(resetCount, 1)
    mounted.unmount()

    // ProfileDetailDrawer collapsible starters & TemplateDetailDrawer save modelScope
    const archProfile: Profile = {
      id: 'architect', name: 'Architect', tags: [],
      starters: [{ label: '系统架构评审', prompt: '评审 {{服务名}}', model: 'anthropic/claude-sonnet-4', thinkingLevel: 'high', modelScope: 'session' }],
    }
    const archStore = makeStore({ locale: 'zh-CN', models: twoModels, profiles: [archProfile] })
    mounted = await mountDomRoot(e(HostStoreProviders, { value: archStore }, e(ProfileDetailDrawer, { profile: archProfile, isNew: false, open: true, inline: true, onClose: () => {} })))
    const toggleBtn = mounted.host.querySelector<HTMLButtonElement>('.profile-starter-toggle')!
    assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false')
    for (const pat of [/系统架构评审/, /置顶/, /claude-sonnet-4 · high · 会话/, /1 个变量/]) assert.match(toggleBtn.textContent ?? '', pat)
    assert.ok(mounted.host.querySelector('.profile-starter-fields') === null)
    await actClick(toggleBtn)
    assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true')
    const fields = mounted.host.querySelector<HTMLElement>('.profile-starter-fields')!
    assert.match(fields.textContent ?? '', /模型预设/)
    assert.match(fields.querySelector('.helmx-model-picker-trigger')?.textContent ?? '', /会话/)
    await actClick(mounted.host.querySelector<HTMLButtonElement>('.profile-starter-add'))
    const items = [...mounted.host.querySelectorAll<HTMLElement>('.profile-starter-item')]
    assert.ok(items.length === 2 && items[1]!.getAttribute('data-expanded') === 'true')
    mounted.unmount()

    const savedCalls: Array<{ id: string; body: Record<string, unknown> }> = []
    const origSave = assetsApi.saveTemplate
    assetsApi.saveTemplate = (async (id: string, body: Record<string, unknown>) => { savedCalls.push({ id, body }); return { id, ...body } as PromptTemplate }) as unknown as typeof assetsApi.saveTemplate
    try {
      const tpl: PromptTemplate = { id: 'arch-tpl', label: '架构模版', prompt: '评审方案', model: 'anthropic/claude-sonnet-4', thinkingLevel: 'high', modelScope: 'nextTurn' }
      mounted = await mountDomRoot(e(HostStoreProviders, { value: archStore }, e(TemplateDetailDrawer, { template: tpl, isNew: false, open: true, inline: true, onClose: () => {} })))
      const tplTrigger = mounted.host.querySelector<HTMLButtonElement>('#template-form-model')!
      assert.match(tplTrigger.textContent ?? '', /临时/)
      await actClick(tplTrigger)
      const pop2 = document.body.querySelector<HTMLElement>('.composer-model-popover')!
      await actClick([...pop2.querySelectorAll<HTMLButtonElement>('[role="radio"], button')].find((b) => b.textContent?.trim() === '会话'))
      assert.match(tplTrigger.textContent ?? '', /会话/)
      await actClick(buttonByText(mounted.host, '保存模板'))
      await flushMacrotask(10)
      assert.deepEqual(savedCalls, [{ id: 'arch-tpl', body: { label: '架构模版', prompt: '评审方案', model: 'anthropic/claude-sonnet-4', thinkingLevel: 'high', modelScope: 'session' } }])
    } finally {
      assetsApi.saveTemplate = origSave
    }
  })

  test('Template model presets (nextTurn & session) in Standby and Composer, slash fuzzy search, and rollback rules', async () => {
    stubMatchMediaFalse()
    // Standby nextTurn preset
    await withConvApiStub({ createId: 88, submissionIdPrefix: 's-standby' }, async ({ submitted }) => {
      const m = await mountStandby(makeStore({ templates: [{ id: 'deep-review', label: '深度代码评审', prompt: '请评审 {{模块}} 的安全性', model: 'openai/gpt-5', thinkingLevel: 'high' }] }))
      const picker = await openTemplatePicker()
      assert.deepEqual(templateOptionLabels(picker), ['纯文本引导', '剪藏摘录', '整理笔记', '双槽联动', '深度代码评审'])
      const gItem = [...picker.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => (el.textContent ?? '').includes('深度代码评审'))!
      // Global badge + next-turn model preset + slot count stay visible on the single picker row
      assert.match(gItem.querySelector('.popover-item-badge')?.textContent ?? '', /Global/)
      assert.match(gItem.querySelector('.popover-item-meta')?.textContent ?? '', /gpt-5 · high · Temp/)
      await actClick(gItem)
      const key = standbyDraftKey({ panel: 'primary', profileId: 'notes' })
      assert.deepEqual([getStandbyDraft(key).nextTurnModel, getStandbyDraft(key).nextTurnThinkingLevel], ['openai/gpt-5', 'high'])
      assert.match(m.host.textContent ?? '', /Temp/)
      const modInput = m.host.querySelector<HTMLInputElement>('input[data-slot-name="模块"]')!
      await actType(modInput, 'auth-token')
      await actKey(modInput, 'Enter')
      await flushMacrotask(10)
      assert.deepEqual([submitted.length, submitted[0]!.payload.text, submitted[0]!.payload.model, submitted[0]!.payload.thinkingLevel], [1, '请评审 auth-token 的安全性', 'openai/gpt-5', 'high'])
      m.unmount()
    })

    // Standby session-scoped preset + rollback on clear
    resetStandbyDrafts()
    await withConvApiStub({ createId: 101, submissionIdPrefix: 's-standby-session' }, async ({ createdInits, patched, submitted }) => {
      const store = makeStore({
        locale: 'zh-CN', models: twoModels,
        templates: [{ id: 'session-arch', label: '架构会话模板', prompt: '设计 {{模块}} 方案', model: 'anthropic/claude-sonnet-4', thinkingLevel: 'high', modelScope: 'session' }],
      })
      const key = standbyDraftKey({ panel: 'primary', profileId: 'notes' })
      updateStandbyDraft(key, { model: 'openai/gpt-5', thinkingLevel: 'off', nextTurnModel: 'openai/gpt-5', nextTurnThinkingLevel: 'high' })
      const m = await mountStandby(store)
      const picker = await openTemplatePicker()
      const gItem = [...picker.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => (el.textContent ?? '').includes('架构会话模板'))!
      assert.match(gItem.querySelector('.popover-item-meta')?.textContent ?? '', /claude-sonnet-4 · high · 会话/)
      await actClick(gItem)
      assert.deepEqual([getStandbyDraft(key).model, getStandbyDraft(key).thinkingLevel, getStandbyDraft(key).nextTurnModel, getStandbyDraft(key).nextTurnThinkingLevel], ['anthropic/claude-sonnet-4', 'high', undefined, undefined])

      await actClick(m.host.querySelector<HTMLButtonElement>('.template-slot-clear-btn'))
      const restored = getStandbyDraft(key)
      assert.deepEqual([restored.model, restored.thinkingLevel, restored.nextTurnModel, restored.nextTurnThinkingLevel, restored.templateModelRollback], ['openai/gpt-5', 'off', 'openai/gpt-5', 'high', undefined])

      await pickTemplate(await openTemplatePicker(), '架构会话模板')
      const modInput = m.host.querySelector<HTMLInputElement>('input[data-slot-name="模块"]')!
      await actType(modInput, 'gateway')
      await actKey(modInput, 'Enter')
      await flushMacrotask(10)
      assert.deepEqual([createdInits[0]?.model, patched[0]?.body, submitted.length, submitted[0]!.payload.model], ['anthropic/claude-sonnet-4', { thinkingLevel: 'high' }, 1, undefined])
      m.unmount()
    })

    // Composer slash fuzzy search + nextTurn preset + session-scoped preset + manual override non-rollback
    await withConvApiStub({ submissionIdPrefix: 's-slash' }, async ({ patched, submitted }) => {
      const conv = makeConv(42, { status: 'idle', model: 'openai/gpt-5' })
      const store = makeConvStore(conv, {
        locale: 'zh-CN', models: twoModels,
        templates: [
          { id: 'release-check', label: '发布前检查清单', prompt: '核对版本 {{版本号}} 的变更风险', model: 'openai/gpt-5', thinkingLevel: 'high' },
          { id: 'session-tpl', label: '长程会话预设', prompt: '分析 {{主题}} 的长期方案', model: 'anthropic/claude-sonnet-4', thinkingLevel: 'high', modelScope: 'session' },
        ],
      })
      const m = await mountComposer(store, conv)
      const ta = await waitForComposerEditor(m.host)

      const opts1 = await typeSlash(ta, '已有正文 /检查')
      const match1 = opts1.find((el) => (el.textContent ?? '').includes('发布前检查清单'))!
      assert.match(match1.textContent ?? '', /通用/)
      await actClick(match1)
      assert.ok(m.host.querySelector('[data-template-slot-composer]') === null && readComposerText(ta) === '已有正文 /检查' && store.getNotices()[0]?.level === 'warning')

      const opts2 = await typeSlash(ta, '/发清')
      await actClick(opts2.find((el) => (el.textContent ?? '').includes('发布前检查清单'))!)
      assert.ok(m.host.querySelector('[data-template-slot-composer]') !== null && /临时/.test(m.host.textContent ?? ''))
      const verInput = m.host.querySelector<HTMLInputElement>('input[data-slot-name="版本号"]')!
      await actType(verInput, 'v0.9.0')
      await actKey(verInput, 'Enter')
      await flushMacrotask(10)
      assert.deepEqual([submitted[0]!.payload.text, submitted[0]!.payload.model, submitted[0]!.payload.thinkingLevel], ['核对版本 v0.9.0 的变更风险', 'openai/gpt-5', 'high'])

      // Session-scoped template: zero network on pick, rollback on clear, no rollback after manual pick
      const opts3 = await typeSlash(await waitForComposerEditor(m.host), '/长程')
      await actClick(opts3.find((el) => (el.textContent ?? '').includes('长程会话预设')))
      assert.deepEqual([patched.length, submitted.length], [0, 1])
      assert.match(m.host.querySelector('.composer-model-temp-badge')?.textContent ?? '', /会话/)
      await actClick(m.host.querySelector<HTMLButtonElement>('.template-slot-clear-btn'))
      assert.ok(m.host.querySelector('.composer-model-temp-badge') === null)

      const opts4 = await typeSlash(await waitForComposerEditor(m.host), '/长程')
      await actClick(opts4[0])
      await actClick(m.host.querySelector<HTMLButtonElement>('button.composer-model-button'))
      const pop = document.body.querySelector<HTMLElement>('.composer-model-popover')!
      await actClick([...pop.querySelectorAll<HTMLButtonElement>('[role="radio"], button')].find((b) => b.textContent?.trim() === '临时'))
      await actClick([...pop.querySelectorAll<HTMLElement>('[data-model-id="openai/gpt-5"] button, button')].find((b) => (b.textContent ?? '').includes('gpt-5')))
      assert.match(m.host.querySelector('.composer-model-temp-badge')?.textContent ?? '', /临时/)
      await actClick(m.host.querySelector<HTMLButtonElement>('.template-slot-clear-btn'))
      assert.match(m.host.querySelector('.composer-model-temp-badge')?.textContent ?? '', /临时/)
      await actClick(m.host.querySelector<HTMLButtonElement>('.composer-model-next-turn-clear'))

      const opts5 = await typeSlash(await waitForComposerEditor(m.host), '/长程')
      await actClick(opts5[0])
      const topicInput = m.host.querySelector<HTMLInputElement>('input[data-slot-name="主题"]')!
      await actType(topicInput, '权限边界')
      await actKey(topicInput, 'Enter')
      await flushMacrotask(10)
      assert.deepEqual(submitted[1]?.payload, { text: '分析 权限边界 的长期方案', model: 'anthropic/claude-sonnet-4', thinkingLevel: 'high', modelScope: 'session' })
    })
  })

  test('Manage templates entry (with/without templates), ownedBy=helmx parity, and history-edit mode integration', async () => {
    stubMatchMediaFalse()
    const opened: Array<{ target: unknown; opts: unknown }> = []
    const spyOpen = (s: ReturnType<typeof makeStore>) =>
      stubStoreActions(s, { openTarget: ((target: unknown, opts: unknown) => { opened.push({ target, opts }) }) as typeof s.actions.openTarget })

    const conv60 = makeConv(60, { status: 'idle' })
    const sWithTpl = makeConvStore(conv60, { locale: 'zh-CN', templates: [{ id: 'daily', label: '每日总结', prompt: '汇报进度' }] })
    spyOpen(sWithTpl)
    await mountComposer(sWithTpl, conv60, { isSplit: true })
    await openPlusMenu('split')
    const manageBtn = document.body.querySelector<HTMLElement>('.composer-plus-menu-manage-item[role="menuitem"]')!
    assert.ok(/管理提示模板/.test(manageBtn.textContent ?? '') && manageBtn.title === '管理通用模板')
    await actClick(manageBtn)
    await flushMacrotask(0)
    assert.ok(document.body.querySelector('.composer-plus-menu') === null)
    assert.deepEqual(opened[0], { target: { kind: 'profiles', tab: 'templates' }, opts: { split: true } })
    mounted!.unmount()

    const emptyProfile: Profile = { id: 'empty-prof', name: 'Empty', tags: [] }
    const emptyConv = makeConv(61, { profileId: 'empty-prof', status: 'idle' })
    const sEmpty = makeConvStore(emptyConv, { locale: 'zh-CN', profiles: [emptyProfile], templates: [] })
    spyOpen(sEmpty)
    await mountComposer(sEmpty, emptyConv)
    await openPlusMenu()
    await actClick([...document.body.querySelectorAll<HTMLElement>('.composer-plus-menu [role="menuitem"]')].find((el) => (el.textContent ?? '').includes('管理提示模板')))
    await flushMacrotask(0)
    assert.deepEqual(opened[1], { target: { kind: 'profiles', tab: 'templates' }, opts: undefined })
    mounted!.unmount()

    resetStandbyDrafts()
    const standbyEmpty = makeStore({ locale: 'en', profiles: [emptyProfile], templates: [] })
    spyOpen(standbyEmpty)
    await mountStandby(standbyEmpty, 'empty-prof')
    await openPlusMenu()
    await actClick([...document.body.querySelectorAll<HTMLElement>('.composer-plus-menu [role="menuitem"]')].find((el) => (el.textContent ?? '').includes('Manage prompt templates')))
    await flushMacrotask(0)
    assert.deepEqual(opened[2], { target: { kind: 'profiles', tab: 'templates' }, opts: undefined })
    mounted!.unmount()

    // ownedBy=helmx parity
    await withConvApiStub({ submissionIdPrefix: 's-helmx-tpl' }, async ({ submitted }) => {
      const helmxConv = makeConv(88, { ownedBy: 'helmx', status: 'idle' })
      const store = makeConvStore(helmxConv, { locale: 'zh-CN', templates: [{ id: 'subagent-check', label: '子代理核验', prompt: '请核验 {{目标}} 的结果', model: 'openai/gpt-5', thinkingLevel: 'high' }] })
      const m = await mountComposer(store, helmxConv)
      await openPlusMenu()
      assert.ok(document.body.querySelector('.composer-plus-menu-templates-item[role="menuitem"]') !== null && document.body.querySelector('.composer-plus-menu-manage-item[role="menuitem"]') !== null)
      await actKey(document.body.querySelector<HTMLElement>('.composer-plus-menu')!, 'Escape'); await flushMacrotask(0)
      await pickTemplate(await openTemplatePicker(), '子代理核验')
      const slotInput = m.host.querySelector<HTMLInputElement>('input[data-slot-name="目标"]')!
      assert.ok(slotInput !== null && !slotInput.disabled && /临时/.test(m.host.textContent ?? ''))
      await actType(slotInput, '构建产物')
      await actKey(slotInput, 'Enter')
      await flushMacrotask(10)
      assert.deepEqual(submitted[0]?.payload, { text: '请核验 构建产物 的结果', model: 'openai/gpt-5', thinkingLevel: 'high', modelScope: 'nextTurn' })
      m.unmount()
    })

    // History-edit mode: plain starter at caret, slotted template + cancelEdit rollback, submit with attachments & replaceFromEntryId
    await withConvApiStub({ submissionIdPrefix: 's-edit' }, async ({ submitted }) => {
      const conv91 = makeConv(91, { status: 'idle' })
      const store = makeConvStore(conv91, { locale: 'zh-CN', templates: [{ id: 'edit-slot-tpl', label: '定向复盘', prompt: '请按 {{维度}} 复盘本轮改动', model: 'openai/gpt-5', thinkingLevel: 'high', modelScope: 'nextTurn' }] })
      const editPrefill = { text: '原始需求', entryId: 12, attachments: [{ id: 'att-edit-1', name: 'spec.png', size: 128, mimeType: 'image/png' }], tick: 1 }
      const m = await mountComposer(store, conv91, { prefill: editPrefill })
      const ta = await waitForComposerEditor(m.host)
      assert.ok(m.host.querySelector('.composer-edit-banner') !== null && readComposerText(ta) === '原始需求')

      const opts = await typeSlash(ta, '原始需求 /纯文本')
      await actClick(opts.find((el) => (el.textContent ?? '').includes('纯文本引导')))
      assert.ok(readComposerText(ta) === '原始需求 你好，帮我总结今天的工作。' && m.host.querySelector('.composer-edit-banner') !== null && store.getNotices().length === 0)

      // History-edit mode: select all → the picker leaves the draft and the full selection alone on Esc, and a slotted pick replaces the selection
      const editDraft = readComposerText(ta)
      await act(async () => { ta.setSelectionRange(0, ta.value.length) })
      const editPicker = await openTemplatePicker()
      assert.equal(readComposerText(ta), editDraft)
      await actKey(pickerSearch(editPicker), 'Escape')
      await flushMacrotask(0)
      assert.deepEqual([readComposerText(ta), ta.selectionStart, ta.selectionEnd], [editDraft, 0, editDraft.length])
      assert.ok(document.activeElement === ta && m.host.querySelector('.composer-edit-banner') !== null)
      await pickTemplate(await openTemplatePicker(), '定向复盘')
      assert.ok(m.host.querySelector('[data-template-slot-composer]') !== null && m.host.querySelector('.composer-edit-banner') !== null && /临时/.test(m.host.textContent ?? ''))

      await actClick(m.host.querySelector<HTMLButtonElement>('.composer-edit-cancel'))
      assert.ok(!m.host.querySelector('.composer-edit-banner') && !m.host.querySelector('[data-template-slot-composer]') && !m.host.querySelector('.composer-model-temp-badge'))

      const nextPrefill = { text: '第二条历史消息', entryId: 24, attachments: [{ id: 'att-edit-2', name: 'log.txt', size: 64, mimeType: 'text/plain' }], tick: 2 }
      await m.rerender(e(HostStoreProviders, { value: store }, e(Composer, { conversation: conv91, prefill: nextPrefill })))
      const opts2 = await typeSlash(await waitForComposerEditor(m.host), '/定向')
      await actClick(opts2.find((el) => (el.textContent ?? '').includes('定向复盘')))
      const dimInput = m.host.querySelector<HTMLInputElement>('input[data-slot-name="维度"]')!
      await actType(dimInput, '安全性')
      await actKey(dimInput, 'Enter')
      await flushMacrotask(10)
      assert.deepEqual(submitted[0]?.payload, { text: '请按 安全性 复盘本轮改动', entryId: 24, expectedStateSeq: 1, model: 'openai/gpt-5', thinkingLevel: 'high', modelScope: 'nextTurn', attachments: ['att-edit-2'] })
    })
  })
})
