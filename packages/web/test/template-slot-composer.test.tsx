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
import { afterEach, describe, test } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ConversationSummary, Profile } from '@helmx/protocol'
import {
  ensureHappyDom,
  flushMacrotask,
  mountDomRoot,
  resetHappyDom,
  typeIntoControl,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { makeTestStore, type TestStoreOverrides } from './helpers/store.js'
import { conversationsApi } from '../src/lib/api.js'
import {
  getStandbyDraft,
  resetStandbyDrafts,
  standbyDraftKey,
} from '../src/conversation/standby-model.js'
import { resetRecoverableDrafts } from '../src/conversation/composer-send/recoverable-draft.js'

ensureHappyDom()

const { HostStoreProviders } = await import('./helpers/host-store.js')
const { AgentStandbyPane } = await import('../src/conversation/AgentStandbyPane.js')
const { Composer } = await import('../src/conversation/Composer.js')
const { ConversationWindowStage } = await import('../src/conversation/ConversationWindowStage.js')
const { ProfileDetailDrawer } = await import('../src/profiles/ProfileDetailDrawer.js')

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
      label: '整理速记',
      prompt: '扫描 inbox 最近 {{范围:7天|14天|30天}} 的速记，围绕 {{关注方向=全部主题}} 给出合并归档建议。',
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
  afterEach(cleanup, { timeout: 60_000 })

  test('freeform typing in plain textarea never hijacks into template mode (even with {{...}}, ${{...}}, {{ .Values }})', { timeout: 60_000 }, async () => {
    stubMatchMediaFalse()
    const store = makeStore()
    mounted = await mountDomRoot(
      e(HostStoreProviders, { value: store }, e(AgentStandbyPane, { profileId: 'notes' })),
    )
    const ta = mounted.host.querySelector<HTMLTextAreaElement>('textarea.composer-textarea')
    assert.ok(ta !== null)

    await act(async () => {
      typeIntoControl(ta, '部署 ${{ secrets.TOKEN }} 和 {{ .Values.tag }} 以及 {{手动输入}}')
    })

    assert.ok(mounted.host.querySelector('[data-template-slot-composer]') === null)
    assert.ok(mounted.host.querySelector('textarea.composer-textarea') === ta)
    assert.equal(ta.value, '部署 ${{ secrets.TOKEN }} 和 {{ .Values.tag }} 以及 {{手动输入}}')
    const key = standbyDraftKey({ panel: 'primary', profileId: 'notes' })
    assert.equal(getStandbyDraft(key).templateSession, undefined)
  })

  test('StandbyIntro distinguishes template vs plain starters, activates slot composer, syncs duplicate slots, and persists draft across remount', { timeout: 60_000 }, async () => {
    stubMatchMediaFalse()
    const store = makeStore()
    mounted = await mountDomRoot(
      e(HostStoreProviders, { value: store }, e(AgentStandbyPane, { profileId: 'notes' })),
    )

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
    const ta = mounted.host.querySelector<HTMLTextAreaElement>('textarea.composer-textarea')
    assert.ok(ta !== null)
    assert.equal(ta.value, '你好，帮我总结今天的工作。')

    // Clear draft, then click duplicate-slot template starter (`双槽联动`).
    await act(async () => {
      typeIntoControl(ta, '')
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

  test('Tab / Shift+Tab cycling, required validation on Enter, Radix Select enum, and valid submit', { timeout: 60_000 }, async () => {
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

      // Tab cycles from slot 1 -> wraps to slot 0; Shift+Tab cycles back to slot 1.
      await act(async () => {
        dispatchKey(contentTextarea, 'Tab')
      })
      assert.ok(document.activeElement === sourceInput, 'Tab wraps to first slot')

      await act(async () => {
        dispatchKey(sourceInput, 'Tab', { shiftKey: true })
      })
      assert.ok(document.activeElement === contentTextarea, 'Shift+Tab wraps back to last slot')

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

  test('inline <input> upgrades dynamically to multiline <textarea> on paste with newlines or Shift+Enter without dropping newlines', { timeout: 60_000 }, async () => {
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

  test('IME composition guards Enter, Tab, and Esc; Esc closes enum dropdown first, clears when untouched, and unwraps preserving text when modified', { timeout: 60_000 }, async () => {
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

      // Activate `整理速记`: slot 0 is enum (`范围:7天|14天|30天`), slot 1 is default (`关注方向=全部主题`).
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

      // Untouched template + Esc -> clears draft completely and returns to plain textarea.
      await act(async () => {
        dispatchKey(focusInput, 'Escape')
      })
      assert.ok(mounted.host.querySelector('[data-template-slot-composer]') === null)
      const clearedTa = mounted.host.querySelector<HTMLTextAreaElement>('textarea.composer-textarea')!
      assert.equal(clearedTa.value, '', 'untouched Esc clears draft')

      // Re-activate, modify `关注方向`, then press Esc -> unwraps to plain textarea preserving filled content!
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
      const unwrappedTa = mounted.host.querySelector<HTMLTextAreaElement>('textarea.composer-textarea')!
      assert.equal(
        unwrappedTa.value,
        '扫描 inbox 最近 7天 的速记，围绕 架构演进 给出合并归档建议。',
        'modified Esc preserves filled text inside plain textarea',
      )
      assert.ok(document.activeElement === unwrappedTa, 'focus moves to plain textarea after unwrap')

      // Clear plain textarea, re-activate `整理速记`, test enum option click + Edit as text / Clear buttons.
      await act(async () => {
        typeIntoControl(unwrappedTa, '')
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
        '扫描 inbox 最近 14天 的速记，围绕 全部主题 给出合并归档建议。',
        'selecting enum option synchronously derives updated draft text',
      )

      // Clicking "Edit as text" unwraps preserving selected enum value.
      const editAsTextBtn = mounted.host.querySelector<HTMLButtonElement>('.template-slot-edit-btn')!
      await act(async () => {
        editAsTextBtn.click()
      })
      assert.ok(mounted.host.querySelector('[data-template-slot-composer]') === null)
      const editedTa = mounted.host.querySelector<HTMLTextAreaElement>('textarea.composer-textarea')!
      assert.equal(editedTa.value, '扫描 inbox 最近 14天 的速记，围绕 全部主题 给出合并归档建议。')

      // Clear plain textarea, re-activate, then click Clear button -> clears both templateSession and text.
      await act(async () => {
        typeIntoControl(editedTa, '')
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

  test('active conversation Composer `+` menu exposes starters, warns on non-empty draft, and supports Mod+Enter queue send', { timeout: 60_000 }, async () => {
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

      // Select `整理速记` starter from `+` menu -> opens TemplateSlotComposer!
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
        '扫描 inbox 最近 7天 的速记，围绕 前端体验 给出合并归档建议。',
      )
    } finally {
      conversationsApi.submitInput = origSubmit
    }
  })

  test('ConversationWindowStage preserves active template slot session across switching conversations A -> B -> A', { timeout: 60_000 }, async () => {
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

  test('ProfileStartersCard renders bilingual interactive slot syntax hint in en and zh-CN with zero Emoji', { timeout: 60_000 }, () => {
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
    assert.doesNotMatch(zhHtml, EMOJI_REGEX)
  })
})
