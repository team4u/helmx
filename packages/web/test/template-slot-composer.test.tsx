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
  mountDomRoot,
  resetHappyDom,
  typeIntoControl,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { withFetchJson } from './helpers/fetch-stub.js'
import { makeConversation, makeTestStore, type TestStoreOverrides } from './helpers/fixtures.js'
import { conversationsApi, assetsApi } from '../src/lib/api.js'
import {
  getStandbyDraft,
  resetStandbyDrafts,
  standbyDraftKey,
  updateStandbyDraft,
} from '../src/conversation/standby-model.js'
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

const defaultModels = [
  { id: 'openai/gpt-5', provider: 'openai', modelId: 'gpt-5', available: true, thinkingLevels: ['off', 'high'] },
]
const twoModels = [
  ...defaultModels,
  {
    id: 'anthropic/claude-sonnet-4',
    provider: 'anthropic',
    modelId: 'claude-sonnet-4',
    available: true,
    thinkingLevels: ['off', 'high'],
  },
]

const notesProfile: Profile = {
  id: 'notes',
  name: 'Notes',
  tags: [],
  starters: [
    { label: '纯文本引导', prompt: '你好，帮我总结今天的工作。' },
    { label: '剪藏摘录', prompt: '提炼以下内容要点存入 inbox（出处：{{出处=无}}）：\n{{原文内容}}' },
    { label: '整理笔记', prompt: '扫描 inbox 最近 {{范围:7天|14天|30天}} 的笔记，围绕 {{关注方向=全部主题}} 给出合并归档建议。' },
    { label: '双槽联动', prompt: '为 {{模块}} 补齐测试，重点验证 {{模块}} 的边界，备注 {{备注?}}' },
  ],
}

const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}) =>
  makeConversation(id, {
    title: `conv-${id}`,
    profileId: 'notes',
    cwd: '/work',
    model: 'openai/gpt-5',
    thinkingLevel: 'off',
    createdAt: id,
    updatedAt: id,
    ...overrides,
  })

const createdStores: Array<ReturnType<typeof makeTestStore>> = []
let mounted: MountedDomRoot | undefined

function makeStore(overrides: TestStoreOverrides = {}) {
  const store = makeTestStore({
    profiles: [notesProfile],
    models: defaultModels,
    modelDefaults: { defaultModel: 'openai/gpt-5' },
    nodes: [{ id: 'local', kind: 'local', online: true }],
    primaryTarget: { kind: 'agent', profileId: 'notes' },
    rightTarget: null,
    focusedPanel: 'primary',
    ...overrides,
  })
  createdStores.push(store)
  return store
}

const makeConvStore = (conv: ConversationSummary, overrides: TestStoreOverrides = {}) =>
  makeStore({
    conversations: [conv],
    conversationDetails: { [conv.id]: { ...conv, entries: [] } },
    primaryTarget: { kind: 'conversation', conversationId: conv.id },
    ...overrides,
  })

function stubMatchMediaFalse(): void {
  window.matchMedia = ((media: string) => ({
    matches: false,
    media,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia
}

const openPlusMenu = (panel: 'primary' | 'split' = 'primary') =>
  act(async () => {
    window.dispatchEvent(new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-plus-menu', panel } }))
  })

function dispatchKey(
  target: HTMLElement,
  key: string,
  opts: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; isComposing?: boolean; keyCode?: number } = {},
): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', {
    key,
    shiftKey: opts.shiftKey ?? false,
    ctrlKey: opts.ctrlKey ?? false,
    metaKey: opts.metaKey ?? false,
    altKey: opts.altKey ?? false,
    bubbles: true,
    cancelable: true,
  })
  if (opts.isComposing === true) Object.defineProperty(ev, 'isComposing', { value: true })
  if (opts.keyCode !== undefined) Object.defineProperty(ev, 'keyCode', { value: opts.keyCode })
  target.dispatchEvent(ev)
  return ev
}

function dispatchPasteText(target: HTMLElement, text: string): Event {
  const ev = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(ev, 'clipboardData', {
    value: { files: [], getData: (t: string) => (t === 'text/plain' || t === 'text' ? text : '') },
  })
  target.dispatchEvent(ev)
  return ev
}

interface ConvApiSpy {
  createdInits: Array<Record<string, unknown>>
  patched: Array<{ id: number; body: Record<string, unknown> }>
  submitted: Array<{ id: number; payload: Record<string, unknown> }>
}

async function withConvApiStub<T>(
  opts: { createId?: number; submissionIdPrefix?: string } = {},
  fn: (spy: ConvApiSpy) => Promise<T>,
): Promise<T> {
  const spy: ConvApiSpy = { createdInits: [], patched: [], submitted: [] }
  const origCreate = conversationsApi.create
  const origPatch = conversationsApi.patch
  const origSubmit = conversationsApi.submitInput
  const createId = opts.createId ?? 99
  const prefix = opts.submissionIdPrefix ?? 's'
  conversationsApi.create = (async (init: Record<string, unknown> = {}) => {
    spy.createdInits.push(init)
    return makeConv(createId, { model: String(init.model ?? 'openai/gpt-5') })
  }) as unknown as typeof conversationsApi.create
  conversationsApi.patch = (async (id: number, body: Record<string, unknown>) => {
    spy.patched.push({ id, body })
    return makeConv(id)
  }) as unknown as typeof conversationsApi.patch
  conversationsApi.submitInput = (async (id: number, payload: Record<string, unknown>) => {
    spy.submitted.push({ id, payload })
    return { submissionId: `${prefix}-${spy.submitted.length}` }
  }) as unknown as typeof conversationsApi.submitInput
  try {
    return await fn(spy)
  } finally {
    conversationsApi.create = origCreate
    conversationsApi.patch = origPatch
    conversationsApi.submitInput = origSubmit
  }
}

async function mountStandby(store: ReturnType<typeof makeStore>, profileId = 'notes') {
  mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, e(AgentStandbyPane, { profileId })))
  return mounted
}

async function typeSlash(ta: HTMLTextAreaElement, text: string): Promise<HTMLElement[]> {
  await act(async () => {
    setComposerText(ta, text)
    setComposerSelection(ta, text.length)
  })
  return [...document.body.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]')]
}

function cleanup(): void {
  mounted?.unmount()
  mounted = undefined
  while (createdStores.length > 0) createdStores.pop()!.dispose()
  resetStandbyDrafts()
  resetRecoverableDrafts()
  resetHappyDom()
}

describe('TemplateSlotComposer & starter integration', () => {
  afterEach(cleanup)

  test('freeform typing in plain textarea never hijacks into template mode (even with {{...}}, ${{...}}, {{ .Values }})', async () => {
    stubMatchMediaFalse()
    const m = await mountStandby(makeStore())
    const ta = await waitForComposerEditor(m.host)
    await typeComposerText(ta, '部署 ${{ secrets.TOKEN }} 和 {{ .Values.tag }} 以及 {{手动输入}}')

    assert.ok(m.host.querySelector('[data-template-slot-composer]') === null)
    assert.ok(findVisibleComposerEditor(m.host) === ta)
    assert.equal(readComposerText(ta), '部署 ${{ secrets.TOKEN }} 和 {{ .Values.tag }} 以及 {{手动输入}}')
    assert.equal(getStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'notes' })).templateSession, undefined)
  })

  test('StandbyIntro distinguishes template vs plain starters, activates slot composer, syncs duplicate slots, and persists draft across remount', async () => {
    stubMatchMediaFalse()
    const store = makeStore()
    await mountStandby(store)
    await waitForComposerEditor(mounted!.host)

    const hero = mounted!.host.querySelector<HTMLElement>('.agent-standby-hero')!
    const heading = mounted!.host.querySelector<HTMLElement>('.agent-standby-heading')!
    const starters = mounted!.host.querySelector<HTMLElement>('.agent-standby-starters')!
    const intro = mounted!.host.querySelector<HTMLElement>('.agent-standby-intro')!
    assert.ok(hero !== null && hero.contains(heading) && hero.contains(starters))
    assert.ok((heading.compareDocumentPosition(starters) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)
    assert.ok((starters.compareDocumentPosition(intro) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)

    const starterBtns = [...mounted!.host.querySelectorAll<HTMLButtonElement>('.timeline-starter-btn')]
    assert.deepEqual(starterBtns.map((b) => b.getAttribute('data-template-slots')), [null, '2', '2', '2'])
    assert.ok(mounted!.host.querySelector('.timeline-starter-slot-count') === null)
    assert.match(starterBtns[1]!.title, /2 slots|2 个变量/)
    assert.doesNotMatch(mounted!.host.innerHTML, EMOJI_REGEX)

    await actClick(starterBtns[0])
    assert.ok(mounted!.host.querySelector('[data-template-slot-composer]') === null)
    const ta = findVisibleComposerEditor(mounted!.host)!
    assert.equal(readComposerText(ta), '你好，帮我总结今天的工作。')

    await typeComposerText(ta, '')
    await actClick(starterBtns[3])

    const editor = mounted!.host.querySelector<HTMLElement>('[data-template-slot-composer]')!
    assert.ok(editor !== null && mounted!.host.querySelector('select') === null)

    const moduleInputs = [...editor.querySelectorAll<HTMLInputElement>('input[data-slot-name="模块"]')]
    assert.equal(moduleInputs.length, 2)
    assert.ok(document.activeElement === moduleInputs[0])

    await actType(moduleInputs[0], 'auth-guard')
    assert.equal(moduleInputs[1]!.value, 'auth-guard')
    const key = standbyDraftKey({ panel: 'primary', profileId: 'notes' })
    assert.equal(getStandbyDraft(key).text, '为 auth-guard 补齐测试，重点验证 auth-guard 的边界，备注 ')
    assert.deepEqual(getStandbyDraft(key).templateSession?.values, { 模块: 'auth-guard', 备注: '' })

    mounted!.unmount()
    await mountStandby(store)
    const restoredInputs = [...mounted!.host.querySelectorAll<HTMLInputElement>('input[data-slot-name="模块"]')]
    assert.deepEqual(restoredInputs.map((i) => i.value), ['auth-guard', 'auth-guard'])
  })

  test('Tab / Shift+Tab cycling, required validation on Enter, Radix Select enum, and valid submit', async () => {
    stubMatchMediaFalse()
    await withConvApiStub({ createId: 99 }, async ({ submitted }) => {
      const m = await mountStandby(makeStore())
      await actClick(m.host.querySelectorAll<HTMLButtonElement>('.timeline-starter-btn')[1])

      const sourceInput = m.host.querySelector<HTMLInputElement>('input[data-slot-name="出处"]')!
      const contentTa = m.host.querySelector<HTMLTextAreaElement>('textarea[data-slot-name="原文内容"]')!
      assert.ok(sourceInput !== null && contentTa !== null)
      assert.equal(sourceInput.value, '无')
      assert.ok(document.activeElement === contentTa)

      assert.equal((await actKey(contentTa, 'Tab')).defaultPrevented, false)
      assert.ok(document.activeElement === contentTa)
      await actKey(contentTa, 'Tab', { shiftKey: true })
      assert.ok(document.activeElement === sourceInput)
      assert.equal((await actKey(sourceInput, 'Tab', { shiftKey: true })).defaultPrevented, false)
      assert.ok(document.activeElement === sourceInput)
      await actKey(sourceInput, 'Tab')
      assert.ok(document.activeElement === contentTa)

      sourceInput.focus()
      assert.ok(document.activeElement === sourceInput)
      await act(async () => {
        window.dispatchEvent(new CustomEvent(
          'helmx:shortcut',
          { detail: { action: 'focus-composer', panel: 'primary' } },
        ))
      })
      assert.ok(document.activeElement === contentTa)

      await actKey(sourceInput, 'Enter')
      await flushMacrotask(0)
      assert.equal(submitted.length, 0)
      assert.ok(document.activeElement === contentTa)
      assert.equal(contentTa.getAttribute('aria-invalid'), 'true')
      assert.ok(m.host.querySelector('.template-slot-error[role="alert"]') !== null)

      await actClick(m.host.querySelector<HTMLButtonElement>('button.btn-send'))
      await flushMacrotask(0)
      assert.equal(submitted.length, 0)
      assert.ok(document.activeElement === contentTa)

      await actType(contentTa, '第一条要点\n第二条要点')
      assert.equal(contentTa.getAttribute('aria-invalid'), null)

      await actKey(contentTa, 'Enter')
      await flushMacrotask(10)
      assert.equal(submitted.length, 1)
      assert.equal(submitted[0]!.payload.text, '提炼以下内容要点存入 inbox（出处：无）：\n第一条要点\n第二条要点')
    })
  })

  test('inline <input> upgrades dynamically to multiline <textarea> on paste with newlines or Shift+Enter without dropping newlines', async () => {
    stubMatchMediaFalse()
    const m = await mountStandby(makeStore())
    await actClick(m.host.querySelectorAll<HTMLButtonElement>('.timeline-starter-btn')[3])

    const inlineInput = m.host.querySelector<HTMLInputElement>('input[data-slot-name="模块"]')!
    await act(async () => {
      dispatchPasteText(inlineInput, '第一行\r\n第二行\n第三行')
    })
    const upgraded = [...m.host.querySelectorAll<HTMLTextAreaElement>('textarea[data-slot-name="模块"]')]
    assert.equal(upgraded.length, 2)
    assert.equal(upgraded[0]!.value, '第一行\n第二行\n第三行')
    assert.ok(document.activeElement === upgraded[0])
    assert.ok(getStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'notes' })).text.includes('第一行\n第二行\n第三行'))

    const noteInput = m.host.querySelector<HTMLInputElement>('input[data-slot-name="备注"]')!
    await act(async () => {
      typeIntoControl(noteInput, '首行')
      noteInput.setSelectionRange(2, 2)
      dispatchKey(noteInput, 'Enter', { shiftKey: true })
    })
    const upgradedNote = m.host.querySelector<HTMLTextAreaElement>('textarea[data-slot-name="备注"]')!
    assert.ok(upgradedNote !== null && document.activeElement === upgradedNote)
    assert.equal(upgradedNote.value, '首行\n')
  })

  test('IME composition guards Enter, Tab, and Esc; Esc closes enum dropdown first, clears when untouched, and unwraps preserving text when modified', async () => {
    stubMatchMediaFalse()
    await withConvApiStub({ createId: 77 }, async ({ submitted }) => {
      const m = await mountStandby(makeStore())
      const organizeBtn = m.host.querySelectorAll<HTMLButtonElement>('.timeline-starter-btn')[2]!
      await actClick(organizeBtn)

      const selectTrigger = m.host.querySelector<HTMLButtonElement>('.template-slot-enum .helmx-select-trigger')!
      const focusInput = m.host.querySelector<HTMLInputElement>('input[data-slot-name="关注方向"]')!
      assert.ok(selectTrigger !== null && m.host.querySelector('select') === null)
      assert.ok(document.activeElement === selectTrigger)

      await act(async () => {
        dispatchKey(focusInput, 'Enter', { isComposing: true })
        dispatchKey(focusInput, 'Escape', { isComposing: true })
        dispatchKey(focusInput, 'Tab', { keyCode: 229 })
      })
      assert.equal(submitted.length, 0)
      assert.ok(m.host.querySelector('[data-template-slot-composer]') !== null)

      await actClick(selectTrigger)
      assert.equal(selectTrigger.getAttribute('aria-expanded'), 'true')
      await actKey(selectTrigger, 'Escape')
      assert.equal(selectTrigger.getAttribute('aria-expanded'), 'false')
      assert.ok(m.host.querySelector('[data-template-slot-composer]') !== null)

      await actKey(focusInput, 'Escape')
      assert.ok(m.host.querySelector('[data-template-slot-composer]') === null)
      const clearedTa = await waitForComposerEditor(m.host)
      assert.equal(readComposerText(clearedTa), '')

      await actClick(organizeBtn)
      const focusInput2 = m.host.querySelector<HTMLInputElement>('input[data-slot-name="关注方向"]')!
      await actType(focusInput2, '架构演进')
      await actKey(focusInput2, 'Escape')
      assert.ok(m.host.querySelector('[data-template-slot-composer]') === null)
      const unwrappedTa = await waitForComposerEditor(m.host)
      assert.equal(readComposerText(unwrappedTa), '扫描 inbox 最近 7天 的笔记，围绕 架构演进 给出合并归档建议。')
      assert.ok(document.activeElement === unwrappedTa)

      await typeComposerText(unwrappedTa, '')
      await actClick(organizeBtn)
      await actClick(m.host.querySelector<HTMLButtonElement>('.template-slot-enum .helmx-select-trigger'))
      const options = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')]
      assert.equal(options.length, 3)
      await actClick(options[1])
      const key = standbyDraftKey({ panel: 'primary', profileId: 'notes' })
      assert.equal(getStandbyDraft(key).text, '扫描 inbox 最近 14天 的笔记，围绕 全部主题 给出合并归档建议。')

      await actClick(m.host.querySelector<HTMLButtonElement>('.template-slot-edit-btn'))
      assert.ok(m.host.querySelector('[data-template-slot-composer]') === null)
      const editedTa = await waitForComposerEditor(m.host)
      assert.equal(readComposerText(editedTa), '扫描 inbox 最近 14天 的笔记，围绕 全部主题 给出合并归档建议。')

      await typeComposerText(editedTa, '')
      await actClick(organizeBtn)
      await actClick(m.host.querySelector<HTMLButtonElement>('.template-slot-clear-btn'))
      assert.ok(m.host.querySelector('[data-template-slot-composer]') === null)
      assert.equal(getStandbyDraft(key).text, '')
      assert.equal(getStandbyDraft(key).templateSession, undefined)
    })
  })

  test('active conversation Composer `+` menu exposes starters, warns on non-empty draft, and supports Mod+Enter queue send', async () => {
    stubMatchMediaFalse()
    await withConvApiStub({}, async ({ submitted }) => {
      const conv = makeConv(11, { status: 'working' })
      const store = makeConvStore(conv)
      mounted = await mountDomRoot(e(
        HostStoreProviders,
        { value: store },
        e(Composer, { conversation: conv, prefill: null }),
      ))
      assert.ok(mounted.host.querySelector('.composer-plus-trigger') !== null)

      await openPlusMenu()
      const menuItems =
        [...document.body.querySelectorAll<HTMLElement>('.composer-plus-menu-starters [role="menuitem"]')]
      assert.equal(menuItems.length, 4)

      await actClick(menuItems[2])
      assert.ok(mounted.host.querySelector('[data-template-slot-composer]') !== null)

      await openPlusMenu()
      await actClick(document.body.querySelectorAll<HTMLElement>('.composer-plus-menu-starters [role="menuitem"]')[0])
      const notices = store.getNotices()
      assert.equal(notices.length, 1)
      assert.equal(notices[0]!.level, 'warning')
      assert.match(String(notices[0]!.title), /Handle the current draft before picking a starter/)
      assert.ok(mounted.host.querySelector('[data-template-slot-composer]') !== null)

      const focusInput = mounted.host.querySelector<HTMLInputElement>('input[data-slot-name="关注方向"]')!
      await actType(focusInput, '前端体验')
      await actKey(focusInput, 'Enter', { ctrlKey: true })
      await flushMacrotask(10)
      assert.equal(submitted.length, 1)
      assert.equal(submitted[0]!.id, 11)
      assert.equal(submitted[0]!.payload.whenBusy, 'followUp')
      assert.equal(submitted[0]!.payload.text, '扫描 inbox 最近 7天 的笔记，围绕 前端体验 给出合并归档建议。')
    })
  })

  test('ConversationWindowStage preserves active template slot session across switching conversations A -> B -> A', async () => {
    stubMatchMediaFalse()
    const convA = makeConv(21, { title: 'conv-A' })
    const convB = makeConv(22, { title: 'conv-B' })
    const store = makeStore({
      conversations: [convA, convB],
      conversationDetails: { 21: { ...convA, entries: [] }, 22: { ...convB, entries: [] } },
      primaryTarget: { kind: 'conversation', conversationId: 21 },
    })

    let setActiveId!: (id: number) => void
    function StageHarness(): React.JSX.Element {
      const [activeId, setId] = React.useState(21)
      setActiveId = setId
      return e(ConversationWindowStage, { activeConversationId: activeId })
    }

    mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, e(StageHarness)))
    const paneA = mounted.host.querySelector<HTMLElement>('.helmx-pane')!
    await actClick(paneA.querySelectorAll<HTMLButtonElement>('.timeline-starter-btn')[1])
    await actType(paneA.querySelector<HTMLInputElement>('input[data-slot-name="出处"]'), 'RFC-42')
    await actType(paneA.querySelector<HTMLTextAreaElement>('textarea[data-slot-name="原文内容"]'), '重要结论')

    await act(async () => { setActiveId(22) })
    await act(async () => { setActiveId(21) })

    assert.equal(paneA.querySelector<HTMLInputElement>('input[data-slot-name="出处"]')?.value, 'RFC-42')
    assert.equal(paneA.querySelector<HTMLTextAreaElement>('textarea[data-slot-name="原文内容"]')?.value, '重要结论')
  })

  test('ProfileStartersCard renders bilingual interactive slot syntax hint in en and zh-CN with zero Emoji', () => {
    const renderProfile = (locale: 'en' | 'zh-CN') =>
      renderToStaticMarkup(
        e(
          HostStoreProviders,
          { value: makeStore({ locale }) },
          e(ProfileDetailDrawer, { profile: notesProfile, isNew: false, open: true, inline: true, onClose: () => {} }),
        ),
      )
    const enHtml = renderProfile('en')
    for (const pat of [
      /profile-starters-syntax-hint/,
      /\{\{name\}\}/,
      /\{\{name=default\}\}/,
      /\{\{name:a\|b\}\}/,
      /\{\{name\?\}\}/,
    ]) {
      assert.match(enHtml, pat)
    }
    assert.doesNotMatch(enHtml, EMOJI_REGEX)

    const zhHtml = renderProfile('zh-CN')
    for (const pat of [/支持交互填空变量/, /\{\{名称\}\}/, /@directory/]) assert.match(zhHtml, pat)
    assert.doesNotMatch(zhHtml, EMOJI_REGEX)
  })

  test('TemplateSlotComposer renders SchemaFieldControl for @directory/@file/@model/@node/@profile with browseNodeId forwarding and zero native <select>', async () => {
    stubMatchMediaFalse()
    await withFetchJson(
      {
        '/api/nodes/gpu-box/dirs*': {
          nodeId: 'gpu-box',
          path: '/srv',
          parent: '/',
          entries: [{ name: 'repo', path: '/srv/repo', kind: 'directory' }],
        },
      },
      async ({ calls }) => {
        const remoteProfile: Profile = {
          id: 'ops',
          name: 'Ops',
          nodeId: 'gpu-box',
          tags: [],
          starters: [
            {
              label: '远端目录评审',
              prompt: '检查 {{目录@directory}} 与 {{配置@file?}}，使用 {{模型@model=openai/gpt-5}} 在 {{节点@node}} 由 {{角色@profile}} 执行',
            },
          ],
        }
        const conv = makeConv(31, { profileId: 'ops', nodeId: 'gpu-box', cwd: '/srv' })
        const store = makeConvStore(conv, {
          profiles: [remoteProfile, notesProfile],
          nodes: [
            { id: 'local', kind: 'local', online: true },
            { id: 'gpu-box', kind: 'byom', online: true },
          ],
        })
        mounted = await mountDomRoot(e(
          HostStoreProviders,
          { value: store },
          e(Composer, { conversation: conv, prefill: null }),
        ))

        await openPlusMenu()
        await actClick(document.body.querySelector<HTMLElement>('.composer-plus-menu-starters [role="menuitem"]'))

        const editor = mounted.host.querySelector<HTMLElement>('[data-template-slot-composer]')!
        assert.ok(editor !== null && editor.querySelector('select') === null)
        for (const fmt of ['directory', 'file', 'model', 'node', 'profile']) {
          assert.ok(editor.querySelector(`[data-slot-format="${fmt}"]`) !== null)
        }

        await actClick(
          editor.querySelector<HTMLButtonElement>(
            '[data-slot-format="directory"] button[aria-label*="Browse"], [data-slot-format="directory"] button[aria-label*="浏览"]',
          ),
        )
        await flushMacrotask(10)
        assert.ok(calls.some((c) => c.url.includes('/api/nodes/gpu-box/dirs')))
      },
      { fallback: {} },
    )
  })

  test('Standby + menu exposes merged profile & global templates and stages one-turn model preset on first send', async () => {
    stubMatchMediaFalse()
    await withConvApiStub({ createId: 88, submissionIdPrefix: 's-standby' }, async ({ submitted }) => {
      const globalTemplates: PromptTemplate[] = [
        { id: 'deep-review', label: '深度代码评审', prompt: '请评审 {{模块}} 的安全性', model: 'openai/gpt-5', thinkingLevel: 'high' },
      ]
      const m = await mountStandby(makeStore({ templates: globalTemplates }))

      await openPlusMenu()
      assert.ok(document.body.querySelector('.composer-plus-menu-starters') !== null)
      const globalItem =
        document.body.querySelector<HTMLElement>('.composer-plus-menu-global-templates [role="menuitem"]')!
      assert.match(globalItem.textContent ?? '', /深度代码评审/)
      await actClick(globalItem)

      const editor = m.host.querySelector<HTMLElement>('[data-template-slot-composer]')!
      const key = standbyDraftKey({ panel: 'primary', profileId: 'notes' })
      assert.equal(getStandbyDraft(key).nextTurnModel, 'openai/gpt-5')
      assert.equal(getStandbyDraft(key).nextTurnThinkingLevel, 'high')
      assert.match(m.host.textContent ?? '', /Temp/)

      const modInput = editor.querySelector<HTMLInputElement>('input[data-slot-name="模块"]')!
      await actType(modInput, 'auth-token')
      await actKey(modInput, 'Enter')
      await flushMacrotask(10)
      assert.equal(submitted.length, 1)
      assert.equal(submitted[0]!.payload.text, '请评审 auth-token 的安全性')
      assert.equal(submitted[0]!.payload.model, 'openai/gpt-5')
      assert.equal(submitted[0]!.payload.thinkingLevel, 'high')
    })
  })

  test('Composer `/` slash menu fuzzy-searches templates, activates slot mode + one-turn model preset, and refuses non-empty draft overwrite', async () => {
    stubMatchMediaFalse()
    await withConvApiStub({ submissionIdPrefix: 's-slash' }, async ({ submitted }) => {
      const conv = makeConv(42, { status: 'idle' })
      const globalTemplates: PromptTemplate[] = [
        {
          id: 'release-check',
          label: '发布前检查清单',
          prompt: '核对版本 {{版本号}} 的变更风险',
          model: 'openai/gpt-5',
          thinkingLevel: 'high',
        },
      ]
      const store = makeConvStore(conv, { locale: 'zh-CN', templates: globalTemplates })
      mounted = await mountDomRoot(e(
        HostStoreProviders,
        { value: store },
        e(Composer, { conversation: conv, prefill: null }),
      ))
      const ta = await waitForComposerEditor(mounted.host)

      const options1 = await typeSlash(ta, '已有正文 /检查')
      const match1 = options1.find((el) => (el.textContent ?? '').includes('发布前检查清单'))!
      assert.ok(match1 !== undefined)
      assert.match(match1.textContent ?? '', /通用/)
      await actClick(match1)
      assert.ok(mounted.host.querySelector('[data-template-slot-composer]') === null)
      assert.equal(readComposerText(ta), '已有正文 /检查')
      assert.equal(store.getNotices()[0]?.level, 'warning')

      const options2 = await typeSlash(ta, '/发清')
      const match2 = options2.find((el) => (el.textContent ?? '').includes('发布前检查清单'))!
      assert.ok(match2 !== undefined)
      await actClick(match2)

      const editor = mounted.host.querySelector<HTMLElement>('[data-template-slot-composer]')!
      assert.ok(editor !== null)
      assert.match(mounted.host.textContent ?? '', /临时/)

      const verInput = editor.querySelector<HTMLInputElement>('input[data-slot-name="版本号"]')!
      await actType(verInput, 'v0.9.0')
      await actKey(verInput, 'Enter')
      await flushMacrotask(10)
      assert.equal(submitted.length, 1)
      assert.equal(submitted[0]!.payload.text, '核对版本 v0.9.0 的变更风险')
      assert.equal(submitted[0]!.payload.model, 'openai/gpt-5')
      assert.equal(submitted[0]!.payload.thinkingLevel, 'high')
    })
  })

  test('Composer `+` menu wraps templates in .composer-plus-menu-templates-scroll and quick `/` trigger inserts `/` at caret 1 on empty draft', async () => {
    stubMatchMediaFalse()
    const conv = makeConv(52, { status: 'idle' })
    const store = makeConvStore(conv, {
      locale: 'en',
      templates: [{ id: 'daily-summary', label: '每日总结', prompt: '总结今天的工作进展' }],
    })
    mounted = await mountDomRoot(e(
      HostStoreProviders,
      { value: store },
      e(Composer, { conversation: conv, prefill: null }),
    ))
    const ta = await waitForComposerEditor(mounted.host)

    await openPlusMenu()
    const scrollBox = document.body.querySelector<HTMLElement>('.composer-plus-menu-templates-scroll')!
    assert.ok(scrollBox !== null)
    assert.ok(scrollBox.querySelector('.composer-plus-menu-starters') !== null)
    assert.ok(scrollBox.querySelector('.composer-plus-menu-global-templates') !== null)
    assert.equal(scrollBox.querySelectorAll(':scope > [role="separator"]').length, 1)
    assert.equal(scrollBox.querySelectorAll('button[tabindex="-1"]').length, 0)

    const menuRoot = document.body.querySelector<HTMLElement>('.composer-plus-menu')!
    const slashItem = menuRoot.querySelector<HTMLElement>('.composer-plus-menu-slash-item[role="menuitem"]')!
    assert.ok(slashItem !== null && slashItem.getAttribute('aria-disabled') === null)
    assert.ok(menuRoot.querySelector('.composer-plus-menu-manage-item[role="menuitem"]') !== null)

    await actClick(slashItem)
    await flushMacrotask(0)
    assert.ok(document.body.querySelector('.composer-plus-menu') === null)
    assert.equal(readComposerText(ta), '/')
    assert.ok(document.activeElement === ta)
    assert.ok(document.body.querySelector('.composer-completion-popover') !== null)
    await act(async () => {
      appendComposerText(ta, 'a')
    })
    assert.equal(readComposerText(ta), '/a')

    await act(async () => {
      dispatchKey(ta, 'Escape')
      setComposerText(ta, 'existing draft')
    })
    await openPlusMenu()
    const slashItemNonEmpty =
      document.body.querySelector<HTMLElement>('.composer-plus-menu-slash-item[role="menuitem"]')!
    assert.equal(slashItemNonEmpty.getAttribute('aria-disabled'), 'true')
    await actClick(slashItemNonEmpty)
    assert.equal(readComposerText(ta), 'existing draft')
  })

  test('ModelPickerControl presetScopeMode switches [会话 | 临时] immediately without re-picking model and keeps reset button on both tabs', async () => {
    stubMatchMediaFalse()
    const store = makeStore({ locale: 'zh-CN', models: twoModels })
    const applied: Array<[string, string | null]> = []
    let resetCount = 0
    function Harness() {
      const [scope, setScope] = React.useState<'nextTurn' | 'session'>('nextTurn')
      const [model, setModel] = React.useState('openai/gpt-5')
      return e(ModelPickerControl, {
        variant: 'field',
        effectiveModel: model,
        activeThinkingLevel: 'high',
        presetScopeMode: { scope, onScopeChange: setScope },
        resetLabel: '不预设模型',
        copy: {
          defaultModeLabel: '会话',
          nextTurnModeLabel: '临时',
          tempOverrideBadge: '临时',
          sessionPresetBadge: '会话',
          nextTurnModeHint: '仅对下一条消息生效',
          sessionModeHint: '切换会话模型，后续多轮持续生效',
        },
        onApply: (m, level) => {
          applied.push([m, level])
          setModel(m)
        },
        onResetDefault: () => {
          resetCount += 1
          setModel('')
        },
      })
    }

    mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, e(Harness)))
    const trigger = mounted.host.querySelector<HTMLButtonElement>('button[role="combobox"]')!
    assert.match(trigger.textContent ?? '', /gpt-5/)
    assert.match(trigger.textContent ?? '', /临时/)
    assert.ok(mounted.host.querySelector('.composer-model-next-turn-clear') === null)

    await actClick(trigger)
    const popover = document.body.querySelector<HTMLElement>('.composer-model-popover')!
    assert.ok(popover.querySelector('.composer-model-reset') !== null)
    assert.match(popover.textContent ?? '', /仅对下一条消息生效/)

    await actClick([...popover.querySelectorAll<HTMLButtonElement>('[role="radio"], button')].find((b) => b.textContent?.trim() === '会话'))
    assert.match(trigger.textContent ?? '', /会话/)
    assert.equal(applied.length, 0)
    assert.ok(popover.querySelector('.composer-model-reset') !== null)
    assert.match(popover.textContent ?? '', /切换会话模型/)

    await actClick(popover.querySelector<HTMLButtonElement>('.composer-model-reset'))
    assert.equal(resetCount, 1)
  })

  test('Standby session-scoped template sets draft.model/thinkingLevel, clears nextTurnModel, passes session model on create, and restores prior draft model on template clear', async () => {
    stubMatchMediaFalse()
    await withConvApiStub({
      createId: 101,
      submissionIdPrefix: 's-standby-session',
    }, async ({ createdInits, patched, submitted }) => {
      const globalTemplates: PromptTemplate[] = [
        {
          id: 'session-arch',
          label: '架构会话模板',
          prompt: '设计 {{模块}} 方案',
          model: 'anthropic/claude-sonnet-4',
          thinkingLevel: 'high',
          modelScope: 'session',
        },
      ]
      const store = makeStore({ locale: 'zh-CN', models: twoModels, templates: globalTemplates })
      const key = standbyDraftKey({ panel: 'primary', profileId: 'notes' })
      updateStandbyDraft(key, {
        model: 'openai/gpt-5',
        thinkingLevel: 'off',
        nextTurnModel: 'openai/gpt-5',
        nextTurnThinkingLevel: 'high',
      })

      const m = await mountStandby(store)
      await openPlusMenu()
      const globalItem =
        document.body.querySelector<HTMLElement>('.composer-plus-menu-global-templates [role="menuitem"]')!
      assert.match(globalItem.textContent ?? '', /claude-sonnet-4 · high · 会话/)
      await actClick(globalItem)

      const afterPick = getStandbyDraft(key)
      assert.equal(afterPick.model, 'anthropic/claude-sonnet-4')
      assert.equal(afterPick.thinkingLevel, 'high')
      assert.equal(afterPick.nextTurnModel, undefined)
      assert.equal(afterPick.nextTurnThinkingLevel, undefined)

      await actClick(m.host.querySelector<HTMLButtonElement>('.template-slot-clear-btn'))
      const afterClear = getStandbyDraft(key)
      assert.equal(afterClear.model, 'openai/gpt-5')
      assert.equal(afterClear.thinkingLevel, 'off')
      assert.equal(afterClear.nextTurnModel, 'openai/gpt-5')
      assert.equal(afterClear.nextTurnThinkingLevel, 'high')
      assert.equal(afterClear.templateModelRollback, undefined)

      await openPlusMenu()
      await actClick(document.body.querySelector<HTMLElement>('.composer-plus-menu-global-templates [role="menuitem"]'))
      const modInput = m.host.querySelector<HTMLInputElement>('input[data-slot-name="模块"]')!
      await actType(modInput, 'gateway')
      await actKey(modInput, 'Enter')
      await flushMacrotask(10)
      assert.equal(createdInits[0]?.model, 'anthropic/claude-sonnet-4')
      assert.deepEqual(patched[0]?.body, { thinkingLevel: 'high' })
      assert.equal(submitted.length, 1)
      assert.equal(submitted[0]!.payload.model, undefined)
    })
  })

  test('Composer session-scoped template makes zero network calls on pick, sends modelScope: session, and rolls back only fromTemplate presets on clear', async () => {
    stubMatchMediaFalse()
    await withConvApiStub({ submissionIdPrefix: 's-composer-session' }, async ({ patched, submitted }) => {
      const conv = makeConv(77, { status: 'idle', model: 'openai/gpt-5' })
      const globalTemplates: PromptTemplate[] = [
        {
          id: 'session-tpl',
          label: '长程会话预设',
          prompt: '分析 {{主题}} 的长期方案',
          model: 'anthropic/claude-sonnet-4',
          thinkingLevel: 'high',
          modelScope: 'session',
        },
      ]
      const store = makeConvStore(conv, { locale: 'zh-CN', models: twoModels, templates: globalTemplates })
      mounted = await mountDomRoot(e(
        HostStoreProviders,
        { value: store },
        e(Composer, { conversation: conv, prefill: null }),
      ))
      const host = mounted.host

      const ta = await waitForComposerEditor(host)
      const opts = await typeSlash(ta, '/长程')
      await actClick(opts.find((el) => (el.textContent ?? '').includes('长程会话预设')))
      assert.equal(patched.length, 0)
      assert.equal(submitted.length, 0)
      assert.match(host.querySelector('.composer-model-temp-badge')?.textContent ?? '', /会话/)

      await actClick(host.querySelector<HTMLButtonElement>('.template-slot-clear-btn'))
      assert.ok(host.querySelector('.composer-model-temp-badge') === null)

      const opts2 = await typeSlash(await waitForComposerEditor(host), '/长程')
      await actClick(opts2[0])
      await actClick(host.querySelector<HTMLButtonElement>('button.composer-model-button'))
      const popover = document.body.querySelector<HTMLElement>('.composer-model-popover')!
      await actClick([...popover.querySelectorAll<HTMLButtonElement>('[role="radio"], button')].find((b) => b.textContent?.trim() === '临时'))
      await actClick([...popover.querySelectorAll<HTMLElement>('[data-model-id="openai/gpt-5"] button, button')].find((b) => (b.textContent ?? '').includes('gpt-5')))
      assert.match(host.querySelector('.composer-model-temp-badge')?.textContent ?? '', /临时/)
      await actClick(host.querySelector<HTMLButtonElement>('.template-slot-clear-btn'))
      assert.match(host.querySelector('.composer-model-temp-badge')?.textContent ?? '', /临时/)
      await actClick(host.querySelector<HTMLButtonElement>('.composer-model-next-turn-clear'))

      const opts3 = await typeSlash(await waitForComposerEditor(host), '/长程')
      await actClick(opts3[0])
      const topicInput = host.querySelector<HTMLInputElement>('input[data-slot-name="主题"]')!
      await actType(topicInput, '权限边界')
      await actKey(topicInput, 'Enter')
      await flushMacrotask(10)
      assert.deepEqual(submitted[0]?.payload, {
        text: '分析 权限边界 的长期方案',
        origin: 'human',
        model: 'anthropic/claude-sonnet-4',
        thinkingLevel: 'high',
        modelScope: 'session',
      })
    })
  })

  test('ProfileStartersCard renders compact collapsible rows with [会话 | 临时] model scope, and TemplateDetailDrawer saves modelScope', async () => {
    stubMatchMediaFalse()
    const profileWithScopedStarter: Profile = {
      id: 'architect',
      name: 'Architect',
      tags: [],
      starters: [{
        label: '系统架构评审',
        prompt: '评审 {{服务名}}',
        model: 'anthropic/claude-sonnet-4',
        thinkingLevel: 'high',
        modelScope: 'session',
      }],
    }
    const store = makeStore({ locale: 'zh-CN', models: twoModels, profiles: [profileWithScopedStarter] })

    mounted = await mountDomRoot(
      e(
        HostStoreProviders,
        { value: store },
        e(
          ProfileDetailDrawer,
          { profile: profileWithScopedStarter, isNew: false, open: true, inline: true, onClose: () => {} },
        ),
      ),
    )
    const toggleBtn = mounted.host.querySelector<HTMLButtonElement>('.profile-starter-toggle')!
    assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false')
    for (const pat of [/系统架构评审/, /置顶/, /claude-sonnet-4 · high · 会话/, /1 个变量/]) {
      assert.match(toggleBtn.textContent ?? '', pat)
    }
    assert.ok(mounted.host.querySelector('.profile-starter-fields') === null)

    await actClick(toggleBtn)
    assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true')
    const fields = mounted.host.querySelector<HTMLElement>('.profile-starter-fields')!
    assert.match(fields.textContent ?? '', /模型预设/)
    assert.match(fields.querySelector('.helmx-model-picker-trigger')?.textContent ?? '', /会话/)

    await actClick(mounted.host.querySelector<HTMLButtonElement>('.profile-starter-add'))
    const items = [...mounted.host.querySelectorAll<HTMLElement>('.profile-starter-item')]
    assert.equal(items.length, 2)
    assert.equal(items[1]!.getAttribute('data-expanded'), 'true')
    mounted.unmount()

    const savedCalls: Array<{ id: string; body: Record<string, unknown> }> = []
    const origSaveTemplate = assetsApi.saveTemplate
    assetsApi.saveTemplate = (async (id: string, body: Record<string, unknown>) => {
      savedCalls.push({ id, body })
      return { id, ...body } as PromptTemplate
    }) as unknown as typeof assetsApi.saveTemplate
    try {
      const tpl: PromptTemplate = {
        id: 'arch-tpl',
        label: '架构模版',
        prompt: '评审方案',
        model: 'anthropic/claude-sonnet-4',
        thinkingLevel: 'high',
        modelScope: 'nextTurn',
      }
      mounted = await mountDomRoot(
        e(
          HostStoreProviders,
          { value: store },
          e(TemplateDetailDrawer, { template: tpl, isNew: false, open: true, inline: true, onClose: () => {} }),
        ),
      )
      const tplTrigger = mounted.host.querySelector<HTMLButtonElement>('#template-form-model')!
      assert.match(tplTrigger.textContent ?? '', /临时/)
      await actClick(tplTrigger)
      const popover = document.body.querySelector<HTMLElement>('.composer-model-popover')!
      await actClick([...popover.querySelectorAll<HTMLButtonElement>('[role="radio"], button')].find((b) => b.textContent?.trim() === '会话'))
      assert.match(tplTrigger.textContent ?? '', /会话/)

      await actClick(buttonByText(mounted.host, '保存模板'))
      await flushMacrotask(10)
      assert.deepEqual(savedCalls, [
        {
          id: 'arch-tpl',
          body: {
            label: '架构模版',
            prompt: '评审方案',
            model: 'anthropic/claude-sonnet-4',
            thinkingLevel: 'high',
            modelScope: 'session',
          },
        },
      ])
    } finally {
      assetsApi.saveTemplate = origSaveTemplate
    }
  })

  test('Composer and StandbyComposer `+` menus expose Manage templates entry when templates exist and when 0 templates exist', async () => {
    stubMatchMediaFalse()
    const opened: Array<{ target: unknown; opts: unknown }> = []
    const spyOpen = (s: ReturnType<typeof makeStore>) => {
      s.actions.openTarget = ((target: unknown, opts: unknown) => {
        opened.push({ target, opts })
      }) as typeof s.actions.openTarget
    }

    const conv = makeConv(60, { status: 'idle' })
    const storeWithTpl = makeConvStore(
      conv,
      { locale: 'zh-CN', templates: [{ id: 'daily', label: '每日总结', prompt: '汇报进度' }] },
    )
    spyOpen(storeWithTpl)
    mounted = await mountDomRoot(e(
      HostStoreProviders,
      { value: storeWithTpl },
      e(Composer, { conversation: conv, prefill: null, isSplit: true }),
    ))
    await openPlusMenu('split')
    const manageBtn = document.body.querySelector<HTMLElement>('.composer-plus-menu-manage-item[role="menuitem"]')!
    assert.match(manageBtn.textContent ?? '', /管理提示模板/)
    assert.equal(manageBtn.title, '管理通用模板')
    await actClick(manageBtn)
    await flushMacrotask(0)
    assert.ok(document.body.querySelector('.composer-plus-menu') === null)
    assert.deepEqual(opened[0], { target: { kind: 'profiles', tab: 'templates' }, opts: { split: true } })
    mounted.unmount()

    const emptyProfile: Profile = { id: 'empty-prof', name: 'Empty', tags: [] }
    const emptyConv = makeConv(61, { profileId: 'empty-prof', status: 'idle' })
    const storeEmpty = makeConvStore(emptyConv, { locale: 'zh-CN', profiles: [emptyProfile], templates: [] })
    spyOpen(storeEmpty)
    mounted = await mountDomRoot(e(
      HostStoreProviders,
      { value: storeEmpty },
      e(Composer, { conversation: emptyConv, prefill: null }),
    ))
    await openPlusMenu()
    await actClick([...document.body.querySelectorAll<HTMLElement>('.composer-plus-menu [role="menuitem"]')].find((el) => (el.textContent ?? '').includes('管理提示模板')))
    await flushMacrotask(0)
    assert.deepEqual(opened[1], { target: { kind: 'profiles', tab: 'templates' }, opts: undefined })
    mounted.unmount()

    resetStandbyDrafts()
    const standbyStore = makeStore({ locale: 'en', profiles: [emptyProfile], templates: [] })
    spyOpen(standbyStore)
    await mountStandby(standbyStore, 'empty-prof')
    await openPlusMenu()
    await actClick([...document.body.querySelectorAll<HTMLElement>('.composer-plus-menu [role="menuitem"]')].find((el) => (el.textContent ?? '').includes('Manage prompt templates')))
    await flushMacrotask(0)
    assert.deepEqual(opened[2], { target: { kind: 'profiles', tab: 'templates' }, opts: undefined })
  })

  test('Composer on ownedBy=helmx conversation enables + menu templates, manage entry, / templates, enabled TemplateSlotComposer, and one-turn preset submit', async () => {
    stubMatchMediaFalse()
    await withConvApiStub({ submissionIdPrefix: 's-helmx-tpl' }, async ({ submitted }) => {
      const conv = makeConv(88, { ownedBy: 'helmx', status: 'idle' })
      const store = makeConvStore(conv, {
        locale: 'zh-CN',
        templates: [{
          id: 'subagent-check',
          label: '子代理核验',
          prompt: '请核验 {{目标}} 的结果',
          model: 'openai/gpt-5',
          thinkingLevel: 'high',
        }],
      })
      mounted = await mountDomRoot(e(
        HostStoreProviders,
        { value: store },
        e(Composer, { conversation: conv, prefill: null }),
      ))

      await openPlusMenu()
      assert.ok(document.body.querySelector('.composer-plus-menu-starters') !== null)
      assert.ok(document.body.querySelector('.composer-plus-menu-manage-item[role="menuitem"]') !== null)
      await actClick(document.body.querySelector<HTMLElement>('.composer-plus-menu-global-templates [role="menuitem"]'))

      const editor = mounted.host.querySelector<HTMLElement>('[data-template-slot-composer]')!
      const slotInput = editor.querySelector<HTMLInputElement>('input[data-slot-name="目标"]')!
      assert.ok(slotInput !== null && !slotInput.disabled)
      assert.match(mounted.host.textContent ?? '', /临时/)

      await actType(slotInput, '构建产物')
      await actKey(slotInput, 'Enter')
      await flushMacrotask(10)
      assert.deepEqual(submitted[0]?.payload, {
        text: '请核验 构建产物 的结果',
        origin: 'human',
        model: 'openai/gpt-5',
        thinkingLevel: 'high',
        modelScope: 'nextTurn',
      })
    })
  })

  test('Composer history-edit mode supports plain starters at caret, slotted templates + model presets with attachments preserved, and cancelEdit preset rollback', async () => {
    stubMatchMediaFalse()
    await withConvApiStub({ submissionIdPrefix: 's-edit' }, async ({ submitted }) => {
      const conv = makeConv(91, { status: 'idle' })
      const store = makeConvStore(conv, {
        locale: 'zh-CN',
        templates: [{
          id: 'edit-slot-tpl',
          label: '定向复盘',
          prompt: '请按 {{维度}} 复盘本轮改动',
          model: 'openai/gpt-5',
          thinkingLevel: 'high',
          modelScope: 'nextTurn',
        }],
      })
      const editPrefill = {
        text: '原始需求',
        entryId: 12,
        attachments: [{ id: 'att-edit-1', name: 'spec.png', size: 128, mimeType: 'image/png' }],
        tick: 1,
      }
      mounted = await mountDomRoot(e(
        HostStoreProviders,
        { value: store },
        e(Composer, { conversation: conv, prefill: editPrefill }),
      ))
      const ta = await waitForComposerEditor(mounted.host)
      assert.ok(mounted.host.querySelector('.composer-edit-banner') !== null)
      assert.equal(readComposerText(ta), '原始需求')

      const opts = await typeSlash(ta, '原始需求 /纯文本')
      await actClick(opts.find((el) => (el.textContent ?? '').includes('纯文本引导')))
      assert.equal(readComposerText(ta), '原始需求 你好，帮我总结今天的工作。')
      assert.ok(mounted.host.querySelector('.composer-edit-banner') !== null)
      assert.equal(store.getNotices().length, 0)

      await act(async () => { ta.setSelectionRange(0, ta.value.length) })
      await openPlusMenu()
      await actClick(document.body.querySelector<HTMLElement>('.composer-plus-menu-global-templates [role="menuitem"]'))
      assert.ok(mounted.host.querySelector('[data-template-slot-composer]') !== null)
      assert.ok(mounted.host.querySelector('.composer-edit-banner') !== null)
      assert.match(mounted.host.textContent ?? '', /临时/)

      await actClick(mounted.host.querySelector<HTMLButtonElement>('.composer-edit-cancel'))
      assert.ok(mounted.host.querySelector('.composer-edit-banner') === null)
      assert.ok(mounted.host.querySelector('[data-template-slot-composer]') === null)
      assert.ok(mounted.host.querySelector('.composer-model-temp-badge') === null)

      const nextEditPrefill = {
        text: '第二条历史消息',
        entryId: 24,
        attachments: [{ id: 'att-edit-2', name: 'log.txt', size: 64, mimeType: 'text/plain' }],
        tick: 2,
      }
      await mounted.rerender(e(
        HostStoreProviders,
        { value: store },
        e(Composer, { conversation: conv, prefill: nextEditPrefill }),
      ))
      const opts2 = await typeSlash(await waitForComposerEditor(mounted.host), '/定向')
      await actClick(opts2.find((el) => (el.textContent ?? '').includes('定向复盘')))

      const dimInput = mounted.host.querySelector<HTMLInputElement>('input[data-slot-name="维度"]')!
      await actType(dimInput, '安全性')
      await actKey(dimInput, 'Enter')
      await flushMacrotask(10)
      assert.deepEqual(submitted[0]?.payload, {
        text: '请按 安全性 复盘本轮改动',
        origin: 'human',
        replaceFromEntryId: 24,
        model: 'openai/gpt-5',
        thinkingLevel: 'high',
        modelScope: 'nextTurn',
        attachments: ['att-edit-2'],
      })
    })
  })
})
