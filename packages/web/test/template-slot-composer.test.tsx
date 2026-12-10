/**
 * DOM interaction tests for the interactive template slot composer:
 * - freeform typing / pasting `{{...}}` / `${{...}}` / `{{ .Values }}` never hijacks into template mode;
 * - StandbyIntro template indicator & clicking plain vs template starters;
 * - auto-focus on first missing required slot (or slot 0 when all have defaults/enums);
 * - same-name slot synchronization & real-time derived plain text;
 * - Tab / Shift+Tab cycling across inputs, textareas, and Radix <Select> (zero native <select>);
 * - Enter missing-required validation (focus + invalid state + alert) & valid submit;
 * - inline <input> paste `\n` & Shift+Enter dynamic multiline upgrade preserving all newlines;
 * - IME composition protection (isComposing / keyCode 229) for Enter, Escape, and Tab;
 * - Esc hierarchy: close open enum dropdown -> clear if untouched -> unwrap to plain textarea if modified;
 * - draft persistence across standby remount / active conversation switching (ConversationWindowStage);
 * - active conversation Composer `+` menu starters, non-empty draft warning, and Mod+Enter queue send;
 * - ProfileStartersCard bilingual syntax hint (en + zh-CN, zero Emoji).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ConversationSummary, Profile, PromptTemplate } from '@helmx/protocol'
import {
  ensureHappyDom,
  flushMacrotask,
  mountDomRoot,
  resetHappyDom,
  typeIntoControl,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { makeTestStore, type TestStoreOverrides } from './helpers/store.js'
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

const notesProfile: Profile = {
  id: 'notes',
  name: 'Notes',
  tags: [],
  starters: [
    { label: '纯文本引导', prompt: '你好，帮我总结今天的工作。' },
    {
      label: '剪藏摘录',
      prompt: '提炼以下内容要点存入 inbox（出处：{{出处=无}}）：\n{{原文内容}}',
    },
    {
      label: '整理笔记',
      prompt: '扫描 inbox 最近 {{范围:7天|14天|30天}} 的笔记，围绕 {{关注方向=全部主题}} 给出合并归档建议。',
    },
    {
      label: '双槽联动',
      prompt: '为 {{模块}} 补齐测试，重点验证 {{模块}} 的边界，备注 {{备注?}}',
    },
  ],
}

function makeConv(id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id,
    title: `conv-${id}`,
    profileId: 'notes',
    tags: [],
    ownedBy: 'human',
    cwd: '/work',
    model: 'openai/gpt-5',
    thinkingLevel: 'off',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 0,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: id,
    updatedAt: id,
    ...overrides,
  }
}

const createdStores: Array<ReturnType<typeof makeTestStore>> = []
let mounted: MountedDomRoot | undefined

function makeStore(overrides: TestStoreOverrides = {}) {
  const store = makeTestStore({
    profiles: [notesProfile],
    models: defaultModels,
    nodes: [{ id: 'local', kind: 'local', online: true }],
    primaryTarget: { kind: 'agent', profileId: 'notes' },
    rightTarget: null,
    focusedPanel: 'primary',
    ...overrides,
  })
  createdStores.push(store)
  return store
}

function stubMatchMediaFalse(): void {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia
}

function dispatchKey(
  target: HTMLElement,
  key: string,
  opts: {
    shiftKey?: boolean
    ctrlKey?: boolean
    metaKey?: boolean
    altKey?: boolean
    isComposing?: boolean
    keyCode?: number
  } = {},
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
  if (opts.isComposing === true) {
    Object.defineProperty(ev, 'isComposing', { value: true })
  }
  if (opts.keyCode !== undefined) {
    Object.defineProperty(ev, 'keyCode', { value: opts.keyCode })
  }
  target.dispatchEvent(ev)
  return ev
}

function dispatchPasteText(target: HTMLElement, text: string): Event {
  const ev = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(ev, 'clipboardData', {
    value: {
      files: [],
      getData: (type: string) => (type === 'text/plain' || type === 'text' ? text : ''),
    },
  })
  target.dispatchEvent(ev)
  return ev
}

function cleanup(): void {
  mounted?.unmount()
  mounted = undefined
  while (createdStores.length > 0) {
    createdStores.pop()!.dispose()
  }
  resetStandbyDrafts()
  resetRecoverableDrafts()
  resetHappyDom()
}

describe('TemplateSlotComposer & starter integration', () => {
  afterEach(cleanup)

  test('freeform typing in plain textarea never hijacks into template mode (even with {{...}}, ${{...}}, {{ .Values }})', async () => {
    stubMatchMediaFalse()
    const store = makeStore()
    mounted = await mountDomRoot(
      e(HostStoreProviders, { value: store }, e(AgentStandbyPane, { profileId: 'notes' })),
    )
    const ta = await waitForComposerEditor(mounted.host)
    assert.ok(ta !== null)

    await act(async () => {
      setComposerText(ta, '部署 ${{ secrets.TOKEN }} 和 {{ .Values.tag }} 以及 {{手动输入}}')
    })

    assert.ok(mounted.host.querySelector('[data-template-slot-composer]') === null)
    assert.ok(findVisibleComposerEditor(mounted.host) === ta)
    assert.equal(readComposerText(ta), '部署 ${{ secrets.TOKEN }} 和 {{ .Values.tag }} 以及 {{手动输入}}')
    const key = standbyDraftKey({ panel: 'primary', profileId: 'notes' })
    assert.equal(getStandbyDraft(key).templateSession, undefined)
  })

  test('StandbyIntro distinguishes template vs plain starters, activates slot composer, syncs duplicate slots, and persists draft across remount', async () => {
    stubMatchMediaFalse()
    const store = makeStore()
    mounted = await mountDomRoot(
      e(HostStoreProviders, { value: store }, e(AgentStandbyPane, { profileId: 'notes' })),
    )
    await waitForComposerEditor(mounted.host)

    const starterBtns = [...mounted.host.querySelectorAll<HTMLButtonElement>('.timeline-starter-btn')]
    assert.equal(starterBtns.length, 4)

    // Plain starter has no slot badge; template starters show slot count badge and zero emoji.
    assert.equal(starterBtns[0]!.getAttribute('data-template-slots'), null)
    assert.equal(starterBtns[1]!.getAttribute('data-template-slots'), '2')
    assert.equal(starterBtns[2]!.getAttribute('data-template-slots'), '2')
    assert.equal(starterBtns[3]!.getAttribute('data-template-slots'), '2')
    assert.doesNotMatch(mounted.host.innerHTML, EMOJI_REGEX)

    // Clicking plain starter fills textarea directly without entering template mode.
    await act(async () => {
      starterBtns[0]!.click()
    })
    assert.ok(mounted.host.querySelector('[data-template-slot-composer]') === null)
    const ta = findVisibleComposerEditor(mounted.host)!
    assert.ok(ta !== null)
    assert.equal(readComposerText(ta), '你好，帮我总结今天的工作。')

    // Clear draft, then click duplicate-slot template starter (`双槽联动`).
    await act(async () => {
      setComposerText(ta, '')
    })
    await act(async () => {
      starterBtns[3]!.click()
    })

    const editor = mounted.host.querySelector<HTMLElement>('[data-template-slot-composer]')
    assert.ok(editor !== null, 'template starter opens TemplateSlotComposer')
    assert.ok(mounted.host.querySelector('select') === null, 'zero native <select> elements')

    // Auto-focuses first missing required slot (`模块` occurrence 0).
    const moduleInputs = [...editor.querySelectorAll<HTMLInputElement>('input[data-slot-name="模块"]')]
    assert.equal(moduleInputs.length, 2)
    assert.ok(document.activeElement === moduleInputs[0], 'auto-focuses first required slot')

    // Typing into occurrence 0 syncs occurrence 1 and standby draft derived text synchronously.
    await act(async () => {
      typeIntoControl(moduleInputs[0]!, 'auth-guard')
    })
    assert.equal(moduleInputs[1]!.value, 'auth-guard')
    const key = standbyDraftKey({ panel: 'primary', profileId: 'notes' })
    assert.equal(getStandbyDraft(key).text, '为 auth-guard 补齐测试，重点验证 auth-guard 的边界，备注 ')
    assert.deepEqual(getStandbyDraft(key).templateSession?.values, { 模块: 'auth-guard', 备注: '' })

    // Unmount and remount AgentStandbyPane (simulating switching away & back): state persists 100%.
    mounted.unmount()
    mounted = await mountDomRoot(
      e(HostStoreProviders, { value: store }, e(AgentStandbyPane, { profileId: 'notes' })),
    )
    const restoredInputs = [...mounted.host.querySelectorAll<HTMLInputElement>('input[data-slot-name="模块"]')]
    assert.equal(restoredInputs.length, 2)
    assert.equal(restoredInputs[0]!.value, 'auth-guard')
    assert.equal(restoredInputs[1]!.value, 'auth-guard')
  })

  test('Tab / Shift+Tab cycling, required validation on Enter, Radix Select enum, and valid submit', async () => {
    stubMatchMediaFalse()
    const submitted: Array<{ id: number; payload: Record<string, unknown> }> = []
    const origCreate = conversationsApi.create
    const origSubmit = conversationsApi.submitInput
    conversationsApi.create = (async () => makeConv(99)) as unknown as typeof conversationsApi.create
    conversationsApi.submitInput = (async (id: number, payload: Record<string, unknown>) => {
      submitted.push({ id, payload })
      return { submissionId: 's1' }
    }) as unknown as typeof conversationsApi.submitInput

    try {
      const store = makeStore()
      mounted = await mountDomRoot(
        e(HostStoreProviders, { value: store }, e(AgentStandbyPane, { profileId: 'notes' })),
      )

      // Activate `剪藏摘录`: slot 0 is inline default (`出处=无`), slot 1 is standalone multiline required (`原文内容`).
      const clipBtn = mounted.host.querySelectorAll<HTMLButtonElement>('.timeline-starter-btn')[1]!
      await act(async () => {
        clipBtn.click()
      })

      const sourceInput = mounted.host.querySelector<HTMLInputElement>('input[data-slot-name="出处"]')!
      const contentTextarea = mounted.host.querySelector<HTMLTextAreaElement>('textarea[data-slot-name="原文内容"]')!
      assert.ok(sourceInput !== null)
      assert.ok(contentTextarea !== null, 'standalone line slot renders as multiline textarea')
      assert.equal(sourceInput.value, '无')
      // Auto-focus skips default slot 0 and lands on missing required slot 1!
      assert.ok(document.activeElement === contentTextarea, 'auto-focus lands on first missing required slot')

      // Non-wrapping Tab / Shift+Tab: Shift+Tab moves from last slot to slot 0, Tab moves slot 0 -> slot 1;
      // at boundaries (Tab on last slot, Shift+Tab on first slot) focus is left to leave naturally.
      let boundaryTab!: KeyboardEvent
      await act(async () => {
        boundaryTab = dispatchKey(contentTextarea, 'Tab')
      })
      assert.equal(boundaryTab.defaultPrevented, false, 'Tab on last slot does not trap/wrap focus')
      assert.ok(document.activeElement === contentTextarea)

      await act(async () => {
        dispatchKey(contentTextarea, 'Tab', { shiftKey: true })
      })
      assert.ok(document.activeElement === sourceInput, 'Shift+Tab moves from slot 1 to slot 0')

      let boundaryShiftTab!: KeyboardEvent
      await act(async () => {
        boundaryShiftTab = dispatchKey(sourceInput, 'Tab', { shiftKey: true })
      })
      assert.equal(boundaryShiftTab.defaultPrevented, false, 'Shift+Tab on first slot does not trap/wrap focus')
      assert.ok(document.activeElement === sourceInput)

      await act(async () => {
        dispatchKey(sourceInput, 'Tab')
      })
      assert.ok(document.activeElement === contentTextarea, 'Tab moves from slot 0 to slot 1')

      // Mod+I (`focus-composer`) focuses first missing required slot even when <textarea> is unmounted.
      sourceInput.focus()
      assert.ok(document.activeElement === sourceInput)
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent('helmx:shortcut', { detail: { action: 'focus-composer', panel: 'primary' } }),
        )
      })
      assert.ok(document.activeElement === contentTextarea, 'Mod+I calls focusFirstSlot() in template slot mode')

      // Press Enter while required slot `原文内容` is empty -> blocks send, focuses missing slot, marks invalid.
      await act(async () => {
        dispatchKey(sourceInput, 'Enter')
      })
      await flushMacrotask(0)
      assert.equal(submitted.length, 0, 'missing required slot blocks submit')
      assert.ok(document.activeElement === contentTextarea, 'focuses missing required slot')
      assert.equal(contentTextarea.getAttribute('aria-invalid'), 'true')
      assert.ok(mounted.host.querySelector('.template-slot-error[role="alert"]') !== null)

      // Clicking the Send button while required slot is still missing also blocks and keeps focus on missing slot.
      const sendBtn = mounted.host.querySelector<HTMLButtonElement>('button.btn-send')!
      assert.ok(sendBtn !== null)
      await act(async () => {
        sendBtn.click()
      })
      await flushMacrotask(0)
      assert.equal(submitted.length, 0, 'Send button click also respects required slot validation')
      assert.ok(document.activeElement === contentTextarea)

      // Fill required slot -> clears invalid -> Enter submits derived text!
      await act(async () => {
        typeIntoControl(contentTextarea, '第一条要点\n第二条要点')
      })
      assert.equal(contentTextarea.getAttribute('aria-invalid'), null)

      await act(async () => {
        dispatchKey(contentTextarea, 'Enter')
      })
      await flushMacrotask(10)
      assert.equal(submitted.length, 1)
      assert.equal(
        submitted[0]!.payload.text,
        '提炼以下内容要点存入 inbox（出处：无）：\n第一条要点\n第二条要点',
      )
    } finally {
      conversationsApi.create = origCreate
      conversationsApi.submitInput = origSubmit
    }
  })

  test('inline <input> upgrades dynamically to multiline <textarea> on paste with newlines or Shift+Enter without dropping newlines', async () => {
    stubMatchMediaFalse()
    const store = makeStore()
    mounted = await mountDomRoot(
      e(HostStoreProviders, { value: store }, e(AgentStandbyPane, { profileId: 'notes' })),
    )

    // Activate `双槽联动` (all slots start inline).
    const btn = mounted.host.querySelectorAll<HTMLButtonElement>('.timeline-starter-btn')[3]!
    await act(async () => {
      btn.click()
    })

    const inlineInput = mounted.host.querySelector<HTMLInputElement>('input[data-slot-name="模块"]')!
    assert.ok(inlineInput !== null)

    // Paste multi-line content into inline <input>: upgrades to <textarea> and preserves every `\n`.
    await act(async () => {
      dispatchPasteText(inlineInput, '第一行\r\n第二行\n第三行')
    })
    const upgradedTextareas = [...mounted.host.querySelectorAll<HTMLTextAreaElement>('textarea[data-slot-name="模块"]')]
    assert.equal(upgradedTextareas.length, 2, 'both duplicate occurrences upgrade to multiline textareas')
    assert.equal(upgradedTextareas[0]!.value, '第一行\n第二行\n第三行')
    assert.ok(document.activeElement === upgradedTextareas[0], 'focus remains on upgraded textarea')
    const key = standbyDraftKey({ panel: 'primary', profileId: 'notes' })
    assert.ok(getStandbyDraft(key).text.includes('第一行\n第二行\n第三行'))

    // Now test Shift+Enter on the optional inline <input> (`备注`).
    const noteInput = mounted.host.querySelector<HTMLInputElement>('input[data-slot-name="备注"]')!
    assert.ok(noteInput !== null)
    await act(async () => {
      typeIntoControl(noteInput, '首行')
      noteInput.setSelectionRange(2, 2)
      dispatchKey(noteInput, 'Enter', { shiftKey: true })
    })
    const upgradedNote = mounted.host.querySelector<HTMLTextAreaElement>('textarea[data-slot-name="备注"]')
    assert.ok(upgradedNote !== null, 'Shift+Enter upgrades inline input to multiline textarea')
    assert.equal(upgradedNote.value, '首行\n')
    assert.ok(document.activeElement === upgradedNote)
  })

  test('IME composition guards Enter, Tab, and Esc; Esc closes enum dropdown first, clears when untouched, and unwraps preserving text when modified', async () => {
    stubMatchMediaFalse()
    const origCreate = conversationsApi.create
    const origSubmit = conversationsApi.submitInput
    let submitCount = 0
    conversationsApi.create = (async () => makeConv(77)) as unknown as typeof conversationsApi.create
    conversationsApi.submitInput = (async () => {
      submitCount += 1
      return { submissionId: 's1' }
    }) as unknown as typeof conversationsApi.submitInput

    try {
      const store = makeStore()
      mounted = await mountDomRoot(
        e(HostStoreProviders, { value: store }, e(AgentStandbyPane, { profileId: 'notes' })),
      )

      // Activate `整理笔记`: slot 0 is enum (`范围:7天|14天|30天`), slot 1 is default (`关注方向=全部主题`).
      const organizeBtn = mounted.host.querySelectorAll<HTMLButtonElement>('.timeline-starter-btn')[2]!
      await act(async () => {
        organizeBtn.click()
      })

      const selectTrigger = mounted.host.querySelector<HTMLButtonElement>('.template-slot-enum .helmx-select-trigger')!
      const focusInput = mounted.host.querySelector<HTMLInputElement>('input[data-slot-name="关注方向"]')!
      assert.ok(selectTrigger !== null, 'enum renders Radix Select trigger')
      assert.ok(mounted.host.querySelector('select') === null, 'never renders native <select>')
      assert.ok(document.activeElement === selectTrigger, 'all-default template auto-focuses slot 0')

      // IME composing Enter / Escape / Tab must all be ignored!
      await act(async () => {
        dispatchKey(focusInput, 'Enter', { isComposing: true })
        dispatchKey(focusInput, 'Escape', { isComposing: true })
        dispatchKey(focusInput, 'Tab', { keyCode: 229 })
      })
      assert.equal(submitCount, 0, 'IME Enter must not submit')
      assert.ok(mounted.host.querySelector('[data-template-slot-composer]') !== null, 'IME Esc must not exit template')

      // Open enum dropdown via click -> Esc closes ONLY the dropdown and keeps template active.
      await act(async () => {
        selectTrigger.click()
      })
      assert.equal(selectTrigger.getAttribute('aria-expanded'), 'true')
      await act(async () => {
        dispatchKey(selectTrigger, 'Escape')
      })
      assert.equal(selectTrigger.getAttribute('aria-expanded'), 'false')
      assert.ok(mounted.host.querySelector('[data-template-slot-composer]') !== null, 'Esc with open dropdown only closes dropdown')

      // Untouched template + Esc -> clears draft completely and returns to plain composer.
      await act(async () => {
        dispatchKey(focusInput, 'Escape')
      })
      assert.ok(mounted.host.querySelector('[data-template-slot-composer]') === null)
      const clearedTa = await waitForComposerEditor(mounted.host)
      assert.equal(readComposerText(clearedTa), '', 'untouched Esc clears draft')

      // Re-activate, modify `关注方向`, then press Esc -> unwraps to plain composer preserving filled content!
      await act(async () => {
        organizeBtn.click()
      })
      const focusInput2 = mounted.host.querySelector<HTMLInputElement>('input[data-slot-name="关注方向"]')!
      await act(async () => {
        typeIntoControl(focusInput2, '架构演进')
      })
      await act(async () => {
        dispatchKey(focusInput2, 'Escape')
      })
      assert.ok(mounted.host.querySelector('[data-template-slot-composer]') === null)
      const unwrappedTa = await waitForComposerEditor(mounted.host)
      assert.equal(
        readComposerText(unwrappedTa),
        '扫描 inbox 最近 7天 的笔记，围绕 架构演进 给出合并归档建议。',
        'modified Esc preserves filled text inside plain composer',
      )
      assert.ok(document.activeElement === unwrappedTa, 'focus moves to plain composer after unwrap')

      // Clear plain composer, re-activate `整理笔记`, test enum option click + Edit as text / Clear buttons.
      await act(async () => {
        setComposerText(unwrappedTa, '')
      })
      await act(async () => {
        organizeBtn.click()
      })
      const trigger3 = mounted.host.querySelector<HTMLButtonElement>('.template-slot-enum .helmx-select-trigger')!
      await act(async () => {
        trigger3.click()
      })
      const options = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')]
      assert.equal(options.length, 3, 'Radix Select renders all 3 enum options')
      await act(async () => {
        options[1]!.click()
      })
      const key = standbyDraftKey({ panel: 'primary', profileId: 'notes' })
      assert.equal(
        getStandbyDraft(key).text,
        '扫描 inbox 最近 14天 的笔记，围绕 全部主题 给出合并归档建议。',
        'selecting enum option synchronously derives updated draft text',
      )

      // Clicking "Edit as text" unwraps preserving selected enum value.
      const editAsTextBtn = mounted.host.querySelector<HTMLButtonElement>('.template-slot-edit-btn')!
      await act(async () => {
        editAsTextBtn.click()
      })
      assert.ok(mounted.host.querySelector('[data-template-slot-composer]') === null)
      const editedTa = await waitForComposerEditor(mounted.host)
      assert.equal(readComposerText(editedTa), '扫描 inbox 最近 14天 的笔记，围绕 全部主题 给出合并归档建议。')

      // Clear plain composer, re-activate, then click Clear button -> clears both templateSession and text.
      await act(async () => {
        setComposerText(editedTa, '')
      })
      await act(async () => {
        organizeBtn.click()
      })
      const clearBtn = mounted.host.querySelector<HTMLButtonElement>('.template-slot-clear-btn')!
      await act(async () => {
        clearBtn.click()
      })
      assert.ok(mounted.host.querySelector('[data-template-slot-composer]') === null)
      assert.equal(getStandbyDraft(key).text, '')
      assert.equal(getStandbyDraft(key).templateSession, undefined)
    } finally {
      conversationsApi.create = origCreate
      conversationsApi.submitInput = origSubmit
    }
  })

  test('active conversation Composer `+` menu exposes starters, warns on non-empty draft, and supports Mod+Enter queue send', async () => {
    stubMatchMediaFalse()
    const submits: Array<{ id: number; payload: Record<string, unknown> }> = []
    const origSubmit = conversationsApi.submitInput
    conversationsApi.submitInput = (async (id: number, payload: Record<string, unknown>) => {
      submits.push({ id, payload })
      return { submissionId: 's1' }
    }) as unknown as typeof conversationsApi.submitInput

    try {
      const conv = makeConv(11, { status: 'working' })
      const store = makeStore({
        conversations: [conv],
        conversationDetails: { 11: { ...conv, entries: [] } },
        primaryTarget: { kind: 'conversation', conversationId: 11 },
      })

      mounted = await mountDomRoot(
        e(HostStoreProviders, { value: store }, e(Composer, { conversation: conv, prefill: null })),
      )

      const plusBtn = mounted.host.querySelector<HTMLButtonElement>('.composer-plus-trigger')!
      assert.ok(plusBtn !== null)

      // Open `+` menu via keyboard shortcut (or click/pointer) and verify starters subgroup renders.
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-plus-menu', panel: 'primary' } }),
        )
      })
      const startersGroup = document.body.querySelector<HTMLElement>('.composer-plus-menu-starters')
      assert.ok(startersGroup !== null, 'active conversation + menu renders profile starters subgroup')
      const menuItems = [...startersGroup.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      assert.equal(menuItems.length, 4)

      // Select `整理笔记` starter from `+` menu -> opens TemplateSlotComposer!
      await act(async () => {
        menuItems[2]!.click()
      })
      const editor = mounted.host.querySelector<HTMLElement>('[data-template-slot-composer]')
      assert.ok(editor !== null, 'clicking template starter in + menu activates TemplateSlotComposer')

      // While draft is non-empty (template active), opening `+` menu and clicking another starter warns without overwriting.
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-plus-menu', panel: 'primary' } }),
        )
      })
      const menuItemsAgain = [
        ...document.body.querySelectorAll<HTMLElement>('.composer-plus-menu-starters [role="menuitem"]'),
      ]
      await act(async () => {
        menuItemsAgain[0]!.click()
      })
      const notices = store.getNotices()
      assert.equal(notices.length, 1)
      assert.equal(notices[0]!.level, 'warning')
      assert.match(String(notices[0]!.title), /Handle the current draft before picking a starter/)
      assert.ok(mounted.host.querySelector('[data-template-slot-composer]') !== null, 'existing template draft preserved')

      // Press Mod+Enter (Ctrl+Enter) while conversation is working -> submits with whenBusy: 'followUp'!
      const focusInput = mounted.host.querySelector<HTMLInputElement>('input[data-slot-name="关注方向"]')!
      await act(async () => {
        typeIntoControl(focusInput, '前端体验')
      })
      await act(async () => {
        dispatchKey(focusInput, 'Enter', { ctrlKey: true })
      })
      await flushMacrotask(10)
      assert.equal(submits.length, 1)
      assert.equal(submits[0]!.id, 11)
      assert.equal(submits[0]!.payload.whenBusy, 'followUp')
      assert.equal(
        submits[0]!.payload.text,
        '扫描 inbox 最近 7天 的笔记，围绕 前端体验 给出合并归档建议。',
      )
    } finally {
      conversationsApi.submitInput = origSubmit
    }
  })

  test('ConversationWindowStage preserves active template slot session across switching conversations A -> B -> A', async () => {
    stubMatchMediaFalse()
    const convA = makeConv(21, { title: 'conv-A' })
    const convB = makeConv(22, { title: 'conv-B' })
    const store = makeStore({
      conversations: [convA, convB],
      conversationDetails: {
        21: { ...convA, entries: [] },
        22: { ...convB, entries: [] },
      },
      primaryTarget: { kind: 'conversation', conversationId: 21 },
    })

    let setActiveId!: (id: number) => void
    function StageHarness(): React.JSX.Element {
      const [activeId, setId] = React.useState(21)
      setActiveId = setId
      return e(ConversationWindowStage, { activeConversationId: activeId })
    }

    mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, e(StageHarness)))

    // On convA (empty timeline), click template starter button `剪藏摘录`.
    const paneA = mounted.host.querySelector<HTMLElement>('.helmx-pane')!
    const clipBtn = paneA.querySelectorAll<HTMLButtonElement>('.timeline-starter-btn')[1]!
    await act(async () => {
      clipBtn.click()
    })
    const sourceInput = paneA.querySelector<HTMLInputElement>('input[data-slot-name="出处"]')!
    const contentTa = paneA.querySelector<HTMLTextAreaElement>('textarea[data-slot-name="原文内容"]')!
    await act(async () => {
      typeIntoControl(sourceInput, 'RFC-42')
      typeIntoControl(contentTa, '重要结论')
    })

    // Switch to convB, then switch back to convA.
    await act(async () => {
      setActiveId(22)
    })
    await act(async () => {
      setActiveId(21)
    })

    assert.equal(paneA.querySelector<HTMLInputElement>('input[data-slot-name="出处"]')?.value, 'RFC-42')
    assert.equal(paneA.querySelector<HTMLTextAreaElement>('textarea[data-slot-name="原文内容"]')?.value, '重要结论')
  })

  test('ProfileStartersCard renders bilingual interactive slot syntax hint in en and zh-CN with zero Emoji', () => {
    const enStore = makeStore({ locale: 'en' })
    const enHtml = renderToStaticMarkup(
      e(
        HostStoreProviders,
        { value: enStore },
        e(ProfileDetailDrawer, {
          profile: notesProfile,
          isNew: false,
          open: true,
          inline: true,
          onClose: () => {},
        }),
      ),
    )
    assert.match(enHtml, /profile-starters-syntax-hint/)
    assert.match(enHtml, /\{\{name\}\}/)
    assert.match(enHtml, /\{\{name=default\}\}/)
    assert.match(enHtml, /\{\{name:a\|b\}\}/)
    assert.match(enHtml, /\{\{name\?\}\}/)
    assert.doesNotMatch(enHtml, EMOJI_REGEX)

    const zhStore = makeStore({ locale: 'zh-CN' })
    const zhHtml = renderToStaticMarkup(
      e(
        HostStoreProviders,
        { value: zhStore },
        e(ProfileDetailDrawer, {
          profile: notesProfile,
          isNew: false,
          open: true,
          inline: true,
          onClose: () => {},
        }),
      ),
    )
    assert.match(zhHtml, /支持交互填空变量/)
    assert.match(zhHtml, /\{\{名称\}\}/)
    assert.match(zhHtml, /@directory/)
    assert.doesNotMatch(zhHtml, EMOJI_REGEX)
  })

  test('TemplateSlotComposer renders SchemaFieldControl for @directory/@file/@model/@node/@profile with browseNodeId forwarding and zero native <select>', async () => {
    stubMatchMediaFalse()
    const origFetch = globalThis.fetch
    const fetchedUrls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      fetchedUrls.push(url)
      if (url.includes('/api/nodes/gpu-box/dirs')) {
        return new Response(
          JSON.stringify({
            nodeId: 'gpu-box',
            path: '/srv',
            parent: '/',
            entries: [{ name: 'repo', path: '/srv/repo', kind: 'directory' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    try {
      const remoteProfile: Profile = {
        id: 'ops',
        name: 'Ops',
        nodeId: 'gpu-box',
        tags: [],
        starters: [
          {
            label: '远端目录评审',
            prompt:
              '检查 {{目录@directory}} 与 {{配置@file?}}，使用 {{模型@model=openai/gpt-5}} 在 {{节点@node}} 由 {{角色@profile}} 执行',
          },
        ],
      }
      const conv = makeConv(31, { profileId: 'ops', nodeId: 'gpu-box', cwd: '/srv' })
      const store = makeStore({
        profiles: [remoteProfile, notesProfile],
        nodes: [
          { id: 'local', kind: 'local', online: true },
          { id: 'gpu-box', kind: 'byom', online: true },
        ],
        conversations: [conv],
        conversationDetails: { 31: { ...conv, entries: [] } },
        primaryTarget: { kind: 'conversation', conversationId: 31 },
      })

      mounted = await mountDomRoot(
        e(HostStoreProviders, { value: store }, e(Composer, { conversation: conv, prefill: null })),
      )

      // Open `+` menu and click `远端目录评审`
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-plus-menu', panel: 'primary' } }),
        )
      })
      const item = document.body.querySelector<HTMLElement>('.composer-plus-menu-starters [role="menuitem"]')!
      assert.ok(item !== null)
      await act(async () => {
        item.click()
      })

      const editor = mounted.host.querySelector<HTMLElement>('[data-template-slot-composer]')!
      assert.ok(editor !== null)
      assert.ok(editor.querySelector('select') === null, 'SchemaFieldControl slots must render zero native <select>')
      assert.ok(editor.querySelector('[data-slot-format="directory"]') !== null)
      assert.ok(editor.querySelector('[data-slot-format="file"]') !== null)
      assert.ok(editor.querySelector('[data-slot-format="model"]') !== null)
      assert.ok(editor.querySelector('[data-slot-format="node"]') !== null)
      assert.ok(editor.querySelector('[data-slot-format="profile"]') !== null)

      // Clicking Browse on `@directory` slot hits `/api/nodes/gpu-box/dirs` (browseNodeId forwarded!)
      const dirBrowseBtn = editor.querySelector<HTMLButtonElement>(
        '[data-slot-format="directory"] button[aria-label*="Browse"], [data-slot-format="directory"] button[aria-label*="浏览"]',
      )!
      assert.ok(dirBrowseBtn !== null, '@directory renders DirectoryInput browse button')
      await act(async () => {
        dirBrowseBtn.click()
      })
      await flushMacrotask(10)
      assert.ok(
        fetchedUrls.some((url) => url.includes('/api/nodes/gpu-box/dirs')),
        `expected browseNodeId=gpu-box dir fetch, got: ${JSON.stringify(fetchedUrls)}`,
      )
    } finally {
      globalThis.fetch = origFetch
    }
  })

  test('Standby + menu exposes merged profile & global templates and stages one-turn model preset on first send', async () => {
    stubMatchMediaFalse()
    const submitted: Array<{ id: number; payload: Record<string, unknown> }> = []
    const origCreate = conversationsApi.create
    const origSubmit = conversationsApi.submitInput
    conversationsApi.create = (async () => makeConv(88)) as unknown as typeof conversationsApi.create
    conversationsApi.submitInput = (async (id: number, payload: Record<string, unknown>) => {
      submitted.push({ id, payload })
      return { submissionId: 's-standby' }
    }) as unknown as typeof conversationsApi.submitInput

    try {
      const globalTemplates: PromptTemplate[] = [
        {
          id: 'deep-review',
          label: '深度代码评审',
          prompt: '请评审 {{模块}} 的安全性',
          model: 'openai/gpt-5',
          thinkingLevel: 'high',
        },
      ]
      const store = makeStore({ templates: globalTemplates })
      mounted = await mountDomRoot(
        e(HostStoreProviders, { value: store }, e(AgentStandbyPane, { profileId: 'notes' })),
      )

      // Open `+` menu on standby page
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-plus-menu', panel: 'primary' } }),
        )
      })
      const profileGroup = document.body.querySelector<HTMLElement>('.composer-plus-menu-starters')
      const globalGroup = document.body.querySelector<HTMLElement>('.composer-plus-menu-global-templates')
      assert.ok(profileGroup !== null, 'standby + menu renders profile templates group')
      assert.ok(globalGroup !== null, 'standby + menu renders global templates group')

      const globalItem = globalGroup.querySelector<HTMLElement>('[role="menuitem"]')!
      assert.ok(globalItem !== null)
      assert.match(globalItem.textContent ?? '', /深度代码评审/)
      await act(async () => {
        globalItem.click()
      })

      // Enters TemplateSlotComposer AND stages one-turn model preset on standby draft
      const editor = mounted.host.querySelector<HTMLElement>('[data-template-slot-composer]')!
      assert.ok(editor !== null)
      const key = standbyDraftKey({ panel: 'primary', profileId: 'notes' })
      assert.equal(getStandbyDraft(key).nextTurnModel, 'openai/gpt-5')
      assert.equal(getStandbyDraft(key).nextTurnThinkingLevel, 'high')
      assert.match(mounted.host.textContent ?? '', /Temp/)

      const modInput = editor.querySelector<HTMLInputElement>('input[data-slot-name="模块"]')!
      await act(async () => {
        typeIntoControl(modInput, 'auth-token')
      })
      await act(async () => {
        dispatchKey(modInput, 'Enter')
      })
      await flushMacrotask(10)
      assert.equal(submitted.length, 1)
      assert.equal(submitted[0]!.payload.text, '请评审 auth-token 的安全性')
      assert.equal(submitted[0]!.payload.model, 'openai/gpt-5')
      assert.equal(submitted[0]!.payload.thinkingLevel, 'high')
    } finally {
      conversationsApi.create = origCreate
      conversationsApi.submitInput = origSubmit
    }
  })

  test('Composer `/` slash menu fuzzy-searches templates, activates slot mode + one-turn model preset, and refuses non-empty draft overwrite', async () => {
    stubMatchMediaFalse()
    const submits: Array<{ id: number; payload: Record<string, unknown> }> = []
    const origSubmit = conversationsApi.submitInput
    conversationsApi.submitInput = (async (id: number, payload: Record<string, unknown>) => {
      submits.push({ id, payload })
      return { submissionId: 's-slash' }
    }) as unknown as typeof conversationsApi.submitInput

    try {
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
      const store = makeStore({
        locale: 'zh-CN',
        templates: globalTemplates,
        conversations: [conv],
        conversationDetails: { 42: { ...conv, entries: [] } },
        primaryTarget: { kind: 'conversation', conversationId: 42 },
      })

      mounted = await mountDomRoot(
        e(HostStoreProviders, { value: store }, e(Composer, { conversation: conv, prefill: null })),
      )
      const ta = await waitForComposerEditor(mounted.host)
      assert.ok(ta !== null)

      // 1. Non-empty draft + `/检查` -> warns and refuses to overwrite draft
      await act(async () => {
        setComposerText(ta, '已有正文 /检查')
        setComposerSelection(ta, '已有正文 /检查'.length)
      })
      const options1 = [...document.body.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]')]
      const match1 = options1.find((el) => (el.textContent ?? '').includes('发布前检查清单'))
      assert.ok(match1 !== undefined, 'Chinese fuzzy search in / menu must show matching global template')
      assert.match(match1.textContent ?? '', /通用/, 'global template carries concise badge')
      await act(async () => {
        match1.click()
      })
      assert.ok(mounted.host.querySelector('[data-template-slot-composer]') === null, 'non-empty draft must not enter template mode')
      assert.equal(readComposerText(ta), '已有正文 /检查', 'non-empty draft must remain intact')
      assert.equal(store.getNotices().length, 1)
      assert.equal(store.getNotices()[0]!.level, 'warning')

      // 2. Clean draft typing `/发清` (Chinese subsequence fuzzy search) -> enters TemplateSlotComposer + stages nextTurnOverride
      await act(async () => {
        setComposerText(ta, '/发清')
        setComposerSelection(ta, '/发清'.length)
      })
      const options2 = [...document.body.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]')]
      const match2 = options2.find((el) => (el.textContent ?? '').includes('发布前检查清单'))
      assert.ok(match2 !== undefined, 'subsequence query /发清 must match 发布前检查清单')
      await act(async () => {
        match2.click()
      })

      const editor = mounted.host.querySelector<HTMLElement>('[data-template-slot-composer]')!
      assert.ok(editor !== null, 'selecting template from / menu activates TemplateSlotComposer instead of inserting dead text')
      assert.match(mounted.host.textContent ?? '', /临时/, 'one-turn model preset visibly staged on ModelPicker')

      const verInput = editor.querySelector<HTMLInputElement>('input[data-slot-name="版本号"]')!
      await act(async () => {
        typeIntoControl(verInput, 'v0.9.0')
      })
      await act(async () => {
        dispatchKey(verInput, 'Enter')
      })
      await flushMacrotask(10)
      assert.equal(submits.length, 1)
      assert.equal(submits[0]!.payload.text, '核对版本 v0.9.0 的变更风险')
      assert.equal(submits[0]!.payload.model, 'openai/gpt-5')
      assert.equal(submits[0]!.payload.thinkingLevel, 'high')
    } finally {
      conversationsApi.submitInput = origSubmit
    }
  })

  test('Composer `+` menu wraps templates in .composer-plus-menu-templates-scroll and quick `/` trigger inserts `/` at caret 1 on empty draft', async () => {
    stubMatchMediaFalse()
    const conv = makeConv(52, { status: 'idle' })
    const globalTemplates: PromptTemplate[] = [
      {
        id: 'daily-summary',
        label: '每日总结',
        prompt: '总结今天的工作进展',
      },
    ]
    const store = makeStore({
      locale: 'en',
      templates: globalTemplates,
      conversations: [conv],
      conversationDetails: { 52: { ...conv, entries: [] } },
      primaryTarget: { kind: 'conversation', conversationId: 52 },
    })

    mounted = await mountDomRoot(
      e(HostStoreProviders, { value: store }, e(Composer, { conversation: conv, prefill: null })),
    )
    const ta = await waitForComposerEditor(mounted.host)
    assert.ok(ta !== null)

    // 1. Empty draft: open `+` menu -> scroll container holds both groups, label row shows clickable `/` trigger.
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-plus-menu', panel: 'primary' } }),
      )
    })
    const scrollBox = document.body.querySelector<HTMLElement>('.composer-plus-menu-templates-scroll')
    assert.ok(scrollBox !== null, 'templates scroll wrapper is rendered')
    assert.ok(scrollBox.querySelector('.composer-plus-menu-starters') !== null, 'profile starters group sits inside scroll wrapper')
    assert.ok(scrollBox.querySelector('.composer-plus-menu-global-templates') !== null, 'global templates group sits inside scroll wrapper')
    assert.equal(
      scrollBox.querySelectorAll(':scope > [role="separator"]').length,
      1,
      'only one separator divides profile starters and global templates inside scroll wrapper',
    )
    const menuRoot = document.body.querySelector<HTMLElement>('.composer-plus-menu')!
    assert.ok(menuRoot !== null)
    assert.equal(
      scrollBox.querySelectorAll('button[tabindex="-1"]').length,
      0,
      'no keyboard-unreachable tabIndex=-1 buttons inside template labels',
    )

    const slashItem = menuRoot.querySelector<HTMLElement>('.composer-plus-menu-slash-item[role="menuitem"]')
    assert.ok(slashItem !== null, 'empty draft exposes keyboard-reachable / search DropdownMenuItem')
    assert.equal(slashItem.getAttribute('aria-disabled'), null)
    const manageItem = menuRoot.querySelector<HTMLElement>('.composer-plus-menu-manage-item[role="menuitem"]')
    assert.ok(manageItem !== null, 'exposes keyboard-reachable Manage templates DropdownMenuItem')

    // Click `.composer-plus-menu-slash-item` -> closes `+` menu, inserts `/`, opens CommandPopover, sets caret to 1.
    await act(async () => {
      slashItem.click()
    })
    await flushMacrotask(0)
    assert.ok(document.body.querySelector('.composer-plus-menu') === null, 'clicking slash item closes + menu')
    assert.equal(readComposerText(ta), '/', 'clicking slash item inserts / into empty draft')
    assert.ok(document.activeElement === ta, 'composer receives focus after closing + menu via slash item')
    assert.ok(document.body.querySelector('.composer-completion-popover') !== null, 'CommandPopover opens for /')
    await act(async () => {
      appendComposerText(ta, 'a')
    })
    assert.equal(readComposerText(ta), '/a', 'caret landed at 1 after /')

    // Close CommandPopover, type non-empty draft, re-open `+` menu -> `/ search` item is disabled and does not mutate draft.
    await act(async () => {
      dispatchKey(ta, 'Escape')
      setComposerText(ta, 'existing draft')
    })
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-plus-menu', panel: 'primary' } }),
      )
    })
    const slashItemNonEmpty = document.body.querySelector<HTMLElement>('.composer-plus-menu-slash-item[role="menuitem"]')
    assert.ok(slashItemNonEmpty !== null)
    assert.equal(slashItemNonEmpty.getAttribute('aria-disabled'), 'true', 'non-empty draft disables quick / search item')
    await act(async () => {
      slashItemNonEmpty.click()
    })
    assert.equal(readComposerText(ta), 'existing draft', 'clicking disabled slash item does not mutate draft')
  })

  test('ModelPickerControl presetScopeMode switches [会话 | 临时] immediately without re-picking model and keeps reset button on both tabs', async () => {
    stubMatchMediaFalse()
    const twoModels = [
      ...defaultModels,
      { id: 'anthropic/claude-sonnet-4', provider: 'anthropic', modelId: 'claude-sonnet-4', available: true, thinkingLevels: ['off', 'high'] },
    ]
    const store = makeStore({ locale: 'zh-CN', models: twoModels })

    let applied: Array<[string, string | null]> = []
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
    assert.ok(trigger !== null)
    assert.match(trigger.textContent ?? '', /gpt-5/)
    assert.match(trigger.textContent ?? '', /临时/)
    assert.ok(mounted.host.querySelector('.composer-model-next-turn-clear') === null, 'field variant never renders sibling × clear button')

    // Open popover -> shows [会话 | 临时] and reset button on 临时 tab
    await act(async () => {
      trigger.click()
    })
    const popover = document.body.querySelector<HTMLElement>('.composer-model-popover')!
    assert.ok(popover !== null)
    assert.ok(popover.querySelector('.composer-model-reset') !== null, 'reset button visible on nextTurn tab')
    assert.match(popover.textContent ?? '', /仅对下一条消息生效/)

    // Click 会话 tab -> updates badge immediately without re-picking model, and reset stays visible
    const sessionTab = [...popover.querySelectorAll<HTMLButtonElement>('[role="radio"], button')].find(
      (btn) => btn.textContent?.trim() === '会话',
    )!
    assert.ok(sessionTab !== undefined)
    await act(async () => {
      sessionTab.click()
    })
    assert.match(trigger.textContent ?? '', /会话/)
    assert.equal(applied.length, 0, 'switching presetScopeMode tab must not require re-picking model')
    assert.ok(popover.querySelector('.composer-model-reset') !== null, 'reset button stays visible on session tab')
    assert.match(popover.textContent ?? '', /切换会话模型/)

    await act(async () => {
      popover.querySelector<HTMLButtonElement>('.composer-model-reset')!.click()
    })
    assert.equal(resetCount, 1)
  })

  test('Standby session-scoped template sets draft.model/thinkingLevel, clears nextTurnModel, passes session model on create, and restores prior draft model on template clear', async () => {
    stubMatchMediaFalse()
    const twoModels = [
      ...defaultModels,
      { id: 'anthropic/claude-sonnet-4', provider: 'anthropic', modelId: 'claude-sonnet-4', available: true, thinkingLevels: ['off', 'high'] },
    ]
    const createdInits: Array<Record<string, unknown>> = []
    const patched: Array<{ id: number; body: Record<string, unknown> }> = []
    const submitted: Array<{ id: number; payload: Record<string, unknown> }> = []
    const origCreate = conversationsApi.create
    const origPatch = conversationsApi.patch
    const origSubmit = conversationsApi.submitInput
    conversationsApi.create = (async (init: Record<string, unknown>) => {
      createdInits.push(init)
      return makeConv(101, { model: String(init.model ?? 'openai/gpt-5') })
    }) as unknown as typeof conversationsApi.create
    conversationsApi.patch = (async (id: number, body: Record<string, unknown>) => {
      patched.push({ id, body })
      return makeConv(id)
    }) as unknown as typeof conversationsApi.patch
    conversationsApi.submitInput = (async (id: number, payload: Record<string, unknown>) => {
      submitted.push({ id, payload })
      return { submissionId: 's-standby-session' }
    }) as unknown as typeof conversationsApi.submitInput

    try {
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
      // Pre-set a prior standby draft model + nextTurnModel to verify rollback & clearing
      updateStandbyDraft(key, {
        model: 'openai/gpt-5',
        thinkingLevel: 'off',
        nextTurnModel: 'openai/gpt-5',
        nextTurnThinkingLevel: 'high',
      })

      mounted = await mountDomRoot(
        e(HostStoreProviders, { value: store }, e(AgentStandbyPane, { profileId: 'notes' })),
      )

      // Pick session-scoped template from `+` menu
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-plus-menu', panel: 'primary' } }),
        )
      })
      const globalItem = document.body.querySelector<HTMLElement>('.composer-plus-menu-global-templates [role="menuitem"]')!
      assert.ok(globalItem !== null)
      assert.match(globalItem.textContent ?? '', /claude-sonnet-4 · high · 会话/)
      await act(async () => {
        globalItem.click()
      })

      const afterPick = getStandbyDraft(key)
      assert.equal(afterPick.model, 'anthropic/claude-sonnet-4')
      assert.equal(afterPick.thinkingLevel, 'high')
      assert.equal(afterPick.nextTurnModel, undefined)
      assert.equal(afterPick.nextTurnThinkingLevel, undefined)

      // Clear template via `×` -> restores prior model/thinking/nextTurnModel
      const clearBtn = mounted.host.querySelector<HTMLButtonElement>('.template-slot-clear-btn')!
      assert.ok(clearBtn !== null)
      await act(async () => {
        clearBtn.click()
      })
      const afterClear = getStandbyDraft(key)
      assert.equal(afterClear.model, 'openai/gpt-5')
      assert.equal(afterClear.thinkingLevel, 'off')
      assert.equal(afterClear.nextTurnModel, 'openai/gpt-5')
      assert.equal(afterClear.nextTurnThinkingLevel, 'high')
      assert.equal(afterClear.templateModelRollback, undefined)

      // Pick session template again, fill slot, and send -> create uses anthropic/claude-sonnet-4 & patch sets thinkingLevel
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-plus-menu', panel: 'primary' } }),
        )
      })
      await act(async () => {
        document.body.querySelector<HTMLElement>('.composer-plus-menu-global-templates [role="menuitem"]')!.click()
      })
      const modInput = mounted.host.querySelector<HTMLInputElement>('input[data-slot-name="模块"]')!
      await act(async () => {
        typeIntoControl(modInput, 'gateway')
      })
      await act(async () => {
        dispatchKey(modInput, 'Enter')
      })
      await flushMacrotask(10)
      assert.equal(createdInits.length, 1)
      assert.equal(createdInits[0]!.model, 'anthropic/claude-sonnet-4')
      assert.equal(patched.length, 1)
      assert.deepEqual(patched[0]!.body, { thinkingLevel: 'high' })
      assert.equal(submitted.length, 1)
      assert.equal(submitted[0]!.payload.model, undefined)
    } finally {
      conversationsApi.create = origCreate
      conversationsApi.patch = origPatch
      conversationsApi.submitInput = origSubmit
    }
  })

  test('Composer session-scoped template makes zero network calls on pick, sends modelScope: session, and rolls back only fromTemplate presets on clear', async () => {
    stubMatchMediaFalse()
    const twoModels = [
      ...defaultModels,
      { id: 'anthropic/claude-sonnet-4', provider: 'anthropic', modelId: 'claude-sonnet-4', available: true, thinkingLevels: ['off', 'high'] },
    ]
    const patches: Array<{ id: number; body: Record<string, unknown> }> = []
    const submits: Array<{ id: number; payload: Record<string, unknown> }> = []
    const origPatch = conversationsApi.patch
    const origSubmit = conversationsApi.submitInput
    conversationsApi.patch = (async (id: number, body: Record<string, unknown>) => {
      patches.push({ id, body })
      return makeConv(id)
    }) as unknown as typeof conversationsApi.patch
    conversationsApi.submitInput = (async (id: number, payload: Record<string, unknown>) => {
      submits.push({ id, payload })
      return { submissionId: 's-composer-session' }
    }) as unknown as typeof conversationsApi.submitInput

    try {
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
      const store = makeStore({
        locale: 'zh-CN',
        models: twoModels,
        templates: globalTemplates,
        conversations: [conv],
        conversationDetails: { 77: { ...conv, entries: [] } },
        primaryTarget: { kind: 'conversation', conversationId: 77 },
      })

      mounted = await mountDomRoot(
        e(HostStoreProviders, { value: store }, e(Composer, { conversation: conv, prefill: null })),
      )
      const ta = await waitForComposerEditor(mounted.host)

      // 1. Select session template via `/` -> zero network calls, shows 会话 badge
      await act(async () => {
        setComposerText(ta, '/长程')
        setComposerSelection(ta, '/长程'.length)
      })
      const match1 = [...document.body.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]')].find(
        (el) => (el.textContent ?? '').includes('长程会话预设'),
      )!
      assert.ok(match1 !== undefined)
      await act(async () => {
        match1.click()
      })
      assert.equal(patches.length, 0, 'picking session template makes zero patch calls before send')
      assert.equal(submits.length, 0)
      assert.match(mounted.host.querySelector('.composer-model-temp-badge')?.textContent ?? '', /会话/)

      // Clear template via `×` -> rolls back fromTemplate preset!
      const clearTplBtn = mounted.host.querySelector<HTMLButtonElement>('.template-slot-clear-btn')!
      await act(async () => {
        clearTplBtn.click()
      })
      assert.ok(mounted.host.querySelector('.composer-model-temp-badge') === null, 'clearing template rolls back fromTemplate preset')

      // 2. Pick template again, manually stage a Temp override via ModelPicker (`fromTemplate: false`), then clear template -> manual override stays!
      const host = mounted.host
      const ta2 = await waitForComposerEditor(host)
      await act(async () => {
        setComposerText(ta2, '/长程')
        setComposerSelection(ta2, '/长程'.length)
      })
      await act(async () => {
        document.body.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]')[0]!.click()
      })
      // Open ModelPicker, switch to 临时 tab, pick openai/gpt-5 (manual override)
      await act(async () => {
        host.querySelector<HTMLButtonElement>('button.composer-model-button')!.click()
      })
      const popover = document.body.querySelector<HTMLElement>('.composer-model-popover')!
      const tempTab = [...popover.querySelectorAll<HTMLButtonElement>('[role="radio"], button')].find(
        (b) => b.textContent?.trim() === '临时',
      )!
      await act(async () => {
        tempTab.click()
      })
      const gptRow = [...popover.querySelectorAll<HTMLElement>('[data-model-id="openai/gpt-5"] button, button')].find(
        (b) => (b.textContent ?? '').includes('gpt-5'),
      )!
      await act(async () => {
        gptRow.click()
      })
      assert.match(host.querySelector('.composer-model-temp-badge')?.textContent ?? '', /临时/)
      // Clear template now -> manual override must NOT be rolled back
      await act(async () => {
        host.querySelector<HTMLButtonElement>('.template-slot-clear-btn')!.click()
      })
      assert.match(host.querySelector('.composer-model-temp-badge')?.textContent ?? '', /临时/, 'manual override survives template clear')
      // Clear manual override
      await act(async () => {
        host.querySelector<HTMLButtonElement>('.composer-model-next-turn-clear')!.click()
      })

      // 3. Pick session template again, fill slot, and submit -> sends { model, thinkingLevel, modelScope: 'session' }
      const ta3 = await waitForComposerEditor(host)
      await act(async () => {
        setComposerText(ta3, '/长程')
        setComposerSelection(ta3, '/长程'.length)
      })
      await act(async () => {
        document.body.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]')[0]!.click()
      })
      const topicInput = mounted.host.querySelector<HTMLInputElement>('input[data-slot-name="主题"]')!
      await act(async () => {
        typeIntoControl(topicInput, '权限边界')
      })
      await act(async () => {
        dispatchKey(topicInput, 'Enter')
      })
      await flushMacrotask(10)
      assert.equal(submits.length, 1)
      assert.deepEqual(submits[0]!.payload, {
        text: '分析 权限边界 的长期方案',
        origin: 'human',
        model: 'anthropic/claude-sonnet-4',
        thinkingLevel: 'high',
        modelScope: 'session',
      })
    } finally {
      conversationsApi.patch = origPatch
      conversationsApi.submitInput = origSubmit
    }
  })

  test('ProfileStartersCard renders compact collapsible rows with [会话 | 临时] model scope, and TemplateDetailDrawer saves modelScope', async () => {
    stubMatchMediaFalse()
    const twoModels = [
      ...defaultModels,
      { id: 'anthropic/claude-sonnet-4', provider: 'anthropic', modelId: 'claude-sonnet-4', available: true, thinkingLevels: ['off', 'high'] },
    ]
    const profileWithScopedStarter: Profile = {
      id: 'architect',
      name: 'Architect',
      tags: [],
      starters: [
        {
          label: '系统架构评审',
          prompt: '评审 {{服务名}}',
          model: 'anthropic/claude-sonnet-4',
          thinkingLevel: 'high',
          modelScope: 'session',
        },
      ],
    }
    const store = makeStore({
      locale: 'zh-CN',
      models: twoModels,
      profiles: [profileWithScopedStarter],
    })

    // 1. ProfileStartersCard collapsible behavior + [会话 | 临时] editing
    mounted = await mountDomRoot(
      e(
        HostStoreProviders,
        { value: store },
        e(ProfileDetailDrawer, {
          profile: profileWithScopedStarter,
          isNew: false,
          open: true,
          inline: true,
          onClose: () => {},
        }),
      ),
    )

    const toggleBtn = mounted.host.querySelector<HTMLButtonElement>('.profile-starter-toggle')!
    assert.ok(toggleBtn !== null)
    assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false', 'existing valid starter starts collapsed')
    assert.match(toggleBtn.textContent ?? '', /系统架构评审/)
    assert.match(toggleBtn.textContent ?? '', /置顶/)
    assert.match(toggleBtn.textContent ?? '', /claude-sonnet-4 · high · 会话/)
    assert.match(toggleBtn.textContent ?? '', /1 个变量/)
    assert.ok(mounted.host.querySelector('.profile-starter-fields') === null, 'collapsed starter hides fields')

    // Click toggle -> expands row and exposes labeled ModelPickerControl with 会话 badge
    await act(async () => {
      toggleBtn.click()
    })
    assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true')
    const fields = mounted.host.querySelector<HTMLElement>('.profile-starter-fields')!
    assert.ok(fields !== null)
    assert.match(fields.textContent ?? '', /模型预设/)
    assert.match(fields.querySelector('.helmx-model-picker-trigger')?.textContent ?? '', /会话/)

    // Click Add starter -> new blank row is auto-expanded (issue !== null)
    const profileHost = mounted.host
    await act(async () => {
      profileHost.querySelector<HTMLButtonElement>('.profile-starter-add')!.click()
    })
    const items = [...mounted.host.querySelectorAll<HTMLElement>('.profile-starter-item')]
    assert.equal(items.length, 2)
    assert.equal(items[1]!.getAttribute('data-expanded'), 'true', 'newly added blank starter auto-expands')

    mounted.unmount()

    // 2. TemplateDetailDrawer saves modelScope: 'session' via assetsApi.saveTemplate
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
          e(TemplateDetailDrawer, {
            template: tpl,
            isNew: false,
            open: true,
            inline: true,
            onClose: () => {},
          }),
        ),
      )

      const tplPickerTrigger = mounted.host.querySelector<HTMLButtonElement>('#template-form-model')!
      assert.match(tplPickerTrigger.textContent ?? '', /临时/)
      await act(async () => {
        tplPickerTrigger.click()
      })
      const popover = document.body.querySelector<HTMLElement>('.composer-model-popover')!
      const sessionTab = [...popover.querySelectorAll<HTMLButtonElement>('[role="radio"], button')].find(
        (b) => b.textContent?.trim() === '会话',
      )!
      await act(async () => {
        sessionTab.click()
      })
      assert.match(tplPickerTrigger.textContent ?? '', /会话/)

      // Save template
      const saveBtn = [...mounted.host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        (b.textContent ?? '').includes('保存模板'),
      )!
      assert.ok(saveBtn !== undefined)
      await act(async () => {
        saveBtn.click()
      })
      await flushMacrotask(10)
      assert.equal(savedCalls.length, 1)
      assert.deepEqual(savedCalls[0], {
        id: 'arch-tpl',
        body: {
          label: '架构模版',
          prompt: '评审方案',
          model: 'anthropic/claude-sonnet-4',
          thinkingLevel: 'high',
          modelScope: 'session',
        },
      })
    } finally {
      assetsApi.saveTemplate = origSaveTemplate
    }
  })

  test('Composer and StandbyComposer `+` menus expose Manage templates entry when templates exist and when 0 templates exist', async () => {
    stubMatchMediaFalse()
    const conv = makeConv(60, { status: 'idle' })
    const opened: Array<{ target: unknown; opts: unknown }> = []

    // 1. With templates (Composer): clicking compact Manage button navigates to { kind: 'profiles', tab: 'templates' }
    const storeWithTpl = makeStore({
      locale: 'zh-CN',
      templates: [{ id: 'daily', label: '每日总结', prompt: '汇报进度' }],
      conversations: [conv],
      conversationDetails: { 60: { ...conv, entries: [] } },
      primaryTarget: { kind: 'conversation', conversationId: 60 },
    })
    storeWithTpl.actions.openTarget = ((target: unknown, opts: unknown) => {
      opened.push({ target, opts })
    }) as typeof storeWithTpl.actions.openTarget

    mounted = await mountDomRoot(
      e(HostStoreProviders, { value: storeWithTpl }, e(Composer, { conversation: conv, prefill: null, isSplit: true })),
    )
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-plus-menu', panel: 'split' } }),
      )
    })
    const manageBtn = document.body.querySelector<HTMLElement>('.composer-plus-menu-manage-item[role="menuitem"]')
    assert.ok(manageBtn !== null, 'renders keyboard-reachable Manage templates DropdownMenuItem when templates exist')
    assert.match(manageBtn.textContent ?? '', /管理提示模板/)
    assert.equal(manageBtn.title, '管理通用模板')
    await act(async () => {
      manageBtn.click()
    })
    await flushMacrotask(0)
    assert.ok(document.body.querySelector('.composer-plus-menu') === null, 'clicking Manage closes + menu')
    assert.deepEqual(opened[0], { target: { kind: 'profiles', tab: 'templates' }, opts: { split: true } })
    mounted.unmount()

    // 2. With 0 templates and 0 starters (Composer): renders DropdownMenuItem "Manage prompt templates"
    const emptyProfile: Profile = { id: 'empty-prof', name: 'Empty', tags: [] }
    const emptyConv = makeConv(61, { profileId: 'empty-prof', status: 'idle' })
    const storeEmpty = makeStore({
      locale: 'zh-CN',
      profiles: [emptyProfile],
      templates: [],
      conversations: [emptyConv],
      conversationDetails: { 61: { ...emptyConv, entries: [] } },
      primaryTarget: { kind: 'conversation', conversationId: 61 },
    })
    storeEmpty.actions.openTarget = ((target: unknown, opts: unknown) => {
      opened.push({ target, opts })
    }) as typeof storeEmpty.actions.openTarget

    mounted = await mountDomRoot(
      e(HostStoreProviders, { value: storeEmpty }, e(Composer, { conversation: emptyConv, prefill: null })),
    )
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-plus-menu', panel: 'primary' } }),
      )
    })
    const manageMenuItem = [...document.body.querySelectorAll<HTMLElement>('.composer-plus-menu [role="menuitem"]')].find(
      (el) => (el.textContent ?? '').includes('管理提示模板'),
    )
    assert.ok(manageMenuItem !== undefined, 'renders Manage prompt templates item when 0 templates exist')
    await act(async () => {
      manageMenuItem.click()
    })
    await flushMacrotask(0)
    assert.deepEqual(opened[1], { target: { kind: 'profiles', tab: 'templates' }, opts: undefined })
    mounted.unmount()

    // 3. StandbyComposer with 0 templates (en locale): renders "Manage prompt templates" item
    resetStandbyDrafts()
    const standbyStore = makeStore({
      locale: 'en',
      profiles: [emptyProfile],
      templates: [],
    })
    standbyStore.actions.openTarget = ((target: unknown, opts: unknown) => {
      opened.push({ target, opts })
    }) as typeof standbyStore.actions.openTarget

    mounted = await mountDomRoot(
      e(HostStoreProviders, { value: standbyStore }, e(AgentStandbyPane, { profileId: 'empty-prof' })),
    )
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-plus-menu', panel: 'primary' } }),
      )
    })
    const standbyManageItem = [
      ...document.body.querySelectorAll<HTMLElement>('.composer-plus-menu [role="menuitem"]'),
    ].find((el) => (el.textContent ?? '').includes('Manage prompt templates'))
    assert.ok(standbyManageItem !== undefined, 'StandbyComposer renders Manage prompt templates item when 0 templates exist')
    await act(async () => {
      standbyManageItem.click()
    })
    await flushMacrotask(0)
    assert.deepEqual(opened[2], { target: { kind: 'profiles', tab: 'templates' }, opts: undefined })
  })

  test('Composer on ownedBy=helmx conversation enables + menu templates, manage entry, / templates, enabled TemplateSlotComposer, and one-turn preset submit', async () => {
    stubMatchMediaFalse()
    const submits: Array<{ id: number; payload: Record<string, unknown> }> = []
    const origSubmit = conversationsApi.submitInput
    conversationsApi.submitInput = (async (id: number, payload: Record<string, unknown>) => {
      submits.push({ id, payload })
      return { submissionId: 's-helmx-tpl' }
    }) as unknown as typeof conversationsApi.submitInput

    try {
      const conv = makeConv(88, { ownedBy: 'helmx', status: 'idle' })
      const globalTemplates: PromptTemplate[] = [
        {
          id: 'subagent-check',
          label: '子代理核验',
          prompt: '请核验 {{目标}} 的结果',
          model: 'openai/gpt-5',
          thinkingLevel: 'high',
        },
      ]
      const store = makeStore({
        locale: 'zh-CN',
        templates: globalTemplates,
        conversations: [conv],
        conversationDetails: { 88: { ...conv, entries: [] } },
        primaryTarget: { kind: 'conversation', conversationId: 88 },
      })

      mounted = await mountDomRoot(
        e(HostStoreProviders, { value: store }, e(Composer, { conversation: conv, prefill: null })),
      )

      // 1. `+` menu exposes profile starters, global templates, and manage templates on ownedBy=helmx
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-plus-menu', panel: 'primary' } }),
        )
      })
      assert.ok(document.body.querySelector('.composer-plus-menu-starters') !== null, 'helmx conversation exposes profile starters')
      const globalGroup = document.body.querySelector<HTMLElement>('.composer-plus-menu-global-templates')
      assert.ok(globalGroup !== null, 'helmx conversation exposes global templates')
      assert.ok(
        document.body.querySelector('.composer-plus-menu-manage-item[role="menuitem"]') !== null,
        'helmx conversation exposes keyboard-reachable manage templates menuitem',
      )

      const item = globalGroup.querySelector<HTMLElement>('[role="menuitem"]')!
      assert.ok(item !== null)
      await act(async () => {
        item.click()
      })

      // 2. TemplateSlotComposer is enabled (not disabled) and one-turn preset is staged & submitted
      const editor = mounted.host.querySelector<HTMLElement>('[data-template-slot-composer]')!
      assert.ok(editor !== null, 'TemplateSlotComposer opens on ownedBy=helmx')
      const slotInput = editor.querySelector<HTMLInputElement>('input[data-slot-name="目标"]')!
      assert.ok(slotInput !== null && !slotInput.disabled, 'TemplateSlotComposer input is enabled on ownedBy=helmx')
      assert.match(mounted.host.textContent ?? '', /临时/, 'one-turn preset staged on ownedBy=helmx')

      await act(async () => {
        typeIntoControl(slotInput, '构建产物')
      })
      await act(async () => {
        dispatchKey(slotInput, 'Enter')
      })
      await flushMacrotask(10)
      assert.equal(submits.length, 1)
      assert.deepEqual(submits[0]!.payload, {
        text: '请核验 构建产物 的结果',
        origin: 'human',
        model: 'openai/gpt-5',
        thinkingLevel: 'high',
        modelScope: 'nextTurn',
      })
    } finally {
      conversationsApi.submitInput = origSubmit
    }
  })

  test('Composer history-edit mode supports plain starters at caret, slotted templates + model presets with attachments preserved, and cancelEdit preset rollback', async () => {
    stubMatchMediaFalse()
    const submits: Array<{ id: number; payload: Record<string, unknown> }> = []
    const origSubmit = conversationsApi.submitInput
    conversationsApi.submitInput = (async (id: number, payload: Record<string, unknown>) => {
      submits.push({ id, payload })
      return { submissionId: `s-edit-${submits.length}` }
    }) as unknown as typeof conversationsApi.submitInput

    try {
      const conv = makeConv(91, { status: 'idle' })
      const globalTemplates: PromptTemplate[] = [
        {
          id: 'edit-slot-tpl',
          label: '定向复盘',
          prompt: '请按 {{维度}} 复盘本轮改动',
          model: 'openai/gpt-5',
          thinkingLevel: 'high',
          modelScope: 'nextTurn',
        },
      ]
      const store = makeStore({
        locale: 'zh-CN',
        templates: globalTemplates,
        conversations: [conv],
        conversationDetails: { 91: { ...conv, entries: [] } },
        primaryTarget: { kind: 'conversation', conversationId: 91 },
      })

      const editPrefill = {
        text: '原始需求',
        entryId: 12,
        attachments: [{ id: 'att-edit-1', name: 'spec.png', size: 128, mimeType: 'image/png' }],
        tick: 1,
      }
      mounted = await mountDomRoot(
        e(HostStoreProviders, { value: store }, e(Composer, { conversation: conv, prefill: editPrefill })),
      )
      const ta = await waitForComposerEditor(mounted.host)
      assert.ok(mounted.host.querySelector('.composer-edit-banner') !== null, 'history edit banner rendered')
      assert.equal(readComposerText(ta), '原始需求')

      // 1. Plain starter via `/` menu in history-edit mode inserts at caret while preserving prefix, edit anchor, and attachment
      await act(async () => {
        setComposerText(ta, '原始需求 /纯文本')
        setComposerSelection(ta, '原始需求 /纯文本'.length)
      })
      const plainOpt = [...document.body.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]')].find(
        (el) => (el.textContent ?? '').includes('纯文本引导'),
      )!
      assert.ok(plainOpt !== undefined)
      await act(async () => {
        plainOpt.click()
      })
      assert.equal(readComposerText(ta), '原始需求 你好，帮我总结今天的工作。')
      assert.ok(mounted.host.querySelector('.composer-edit-banner') !== null, 'history edit mode preserved after plain starter')
      assert.equal(store.getNotices().length, 0)

      // 2. Selecting all text in history-edit mode and picking a slotted template via `+` menu opens TemplateSlotComposer + stages model preset while keeping edit anchor & attachment
      await act(async () => {
        ta.setSelectionRange(0, ta.value.length)
      })
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-plus-menu', panel: 'primary' } }),
        )
      })
      const slotItem = document.body.querySelector<HTMLElement>('.composer-plus-menu-global-templates [role="menuitem"]')!
      assert.ok(slotItem !== null)
      await act(async () => {
        slotItem.click()
      })
      const editor = mounted.host.querySelector<HTMLElement>('[data-template-slot-composer]')
      assert.ok(editor !== null, 'slotted template activates when existing text is fully selected in history-edit mode')
      assert.ok(mounted.host.querySelector('.composer-edit-banner') !== null, 'history edit banner stays active with template')
      assert.match(mounted.host.textContent ?? '', /临时/, 'template model preset staged during idle history edit')

      // 3. Clicking Cancel edit exits edit mode AND rolls back the template-staged model preset
      const cancelBtn = mounted.host.querySelector<HTMLButtonElement>('.composer-edit-cancel')!
      await act(async () => {
        cancelBtn.click()
      })
      assert.ok(mounted.host.querySelector('.composer-edit-banner') === null)
      assert.ok(mounted.host.querySelector('[data-template-slot-composer]') === null)
      assert.ok(mounted.host.querySelector('.composer-model-temp-badge') === null, 'cancelEdit must roll back fromTemplate model preset')

      // 4. Re-enter history edit, clear text, type `/定向` -> fill slot -> submit sends replaceFromEntryId + model preset + preserved attachment
      const nextEditPrefill = {
        text: '第二条历史消息',
        entryId: 24,
        attachments: [{ id: 'att-edit-2', name: 'log.txt', size: 64, mimeType: 'text/plain' }],
        tick: 2,
      }
      await mounted.rerender(
        e(HostStoreProviders, { value: store }, e(Composer, { conversation: conv, prefill: nextEditPrefill })),
      )
      const ta2 = await waitForComposerEditor(mounted.host)
      await act(async () => {
        setComposerText(ta2, '/定向')
        setComposerSelection(ta2, '/定向'.length)
      })
      const slotOpt = [...document.body.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]')].find(
        (el) => (el.textContent ?? '').includes('定向复盘'),
      )!
      assert.ok(slotOpt !== undefined)
      await act(async () => {
        slotOpt.click()
      })
      const dimInput = mounted.host.querySelector<HTMLInputElement>('input[data-slot-name="维度"]')!
      assert.ok(dimInput !== null)
      await act(async () => {
        typeIntoControl(dimInput, '安全性')
      })
      await act(async () => {
        dispatchKey(dimInput, 'Enter')
      })
      await flushMacrotask(10)
      assert.equal(submits.length, 1)
      assert.deepEqual(submits[0]!.payload, {
        text: '请按 安全性 复盘本轮改动',
        origin: 'human',
        replaceFromEntryId: 24,
        model: 'openai/gpt-5',
        thinkingLevel: 'high',
        modelScope: 'nextTurn',
        attachments: ['att-edit-2'],
      })
    } finally {
      conversationsApi.submitInput = origSubmit
    }
  })
})
