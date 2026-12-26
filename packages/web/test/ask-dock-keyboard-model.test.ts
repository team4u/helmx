/**
 * AskCard 纯键盘处理器（ask-dock-keyboard-model.ts）单测。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import type { AskAnswers } from '@helmx/protocol'
import type { AskDisplaySpec, AskDisplayField } from '../src/conversation/ask-dock/schema-model.js'
import {
  canWindowAskShortcutHandle,
  focusConfirmButtonByDigit,
  handleArrowKeys,
  handleEnterAdvance,
  handleEscapeToCancel,
  handleModifierEnter,
  handleStepNavigationKeys,
  selectChoiceByDigit,
  type AskCardKeyboardBridge,
  type AskKeyEvent,
  type AskKeyboardChoiceTarget,
} from '../src/conversation/ask-dock-model.js'

type Mods = { shift?: boolean; alt?: boolean; ctrl?: boolean; meta?: boolean }
const keyEvent = (key: string, m: Mods = {}): AskKeyEvent =>
  new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, shiftKey: !!m.shift, altKey: !!m.alt, ctrlKey: !!m.ctrl, metaKey: !!m.meta })

const choiceField = (name: string, opts: { multiple?: boolean; allowCustom?: boolean } = {}): AskDisplayField => ({
  name, label: name, type: 'choice', required: true, options: [{ value: `${name}-a`, label: 'A' }, { value: `${name}-b`, label: 'B' }], ...opts,
})
const textField = (name: string): AskDisplayField => ({ name, label: name, type: 'text', required: true })
const askOf = (fields: AskDisplayField[]): AskDisplaySpec => ({ id: 'ask-kb', conversationId: 1, title: 't', fields, kind: 'approval', inputSchema: { type: 'object' }, initialValues: {}, status: 'pending', createdAt: 0 })

type Bridge = Partial<AskCardKeyboardBridge>
type Handler = (bridge: AskCardKeyboardBridge, event: AskKeyEvent) => boolean

// Report all effects in order, including a handled key that intentionally keeps its native action.
function press(handle: Handler, key: string, state: Bridge, expected: unknown[], mods: Mods = {}, handled = true, prevented = handled) {
  const effects: unknown[] = []
  const bridge: AskCardKeyboardBridge = {
    ask: askOf([]), isStepper: false, isSingleConfirm: false, lastStepIndex: 0,
    formEl: document.createElement('form'), targetEl: null, sourceOrigin: 'form',
    curStep: 0, curAnswers: {}, choiceTarget: undefined, cancelBtnRef: { current: null },
    setActiveStep: value => effects.push({ step: typeof value === 'function' ? value(bridge.curStep) : value }),
    focusStepPrimaryControl: focus => { effects.push({ focus }); return true },
    submitAnswers: async submit => { effects.push({ submit }) },
    applyFieldPatch(index, patch, meta) {
      effects.push({ index, patch, meta })
      return { ...bridge.curAnswers, ...patch }
    },
    advanceOrSubmitFromStep: (advance, answers) => effects.push({ advance, answers }),
    requestOptionFocus: (field, option) => effects.push({ field, option }),
    requestCustomFocus: custom => effects.push({ custom }),
    ...state,
  }
  const event = keyEvent(key, mods)
  assert.deepEqual([handle(bridge, event), event.defaultPrevented, effects], [handled, prevented, expected], key)
}
const pass = (handler: Handler, key: string, state: Bridge, mods?: Mods) => press(handler, key, state, [], mods, false)
const confirm = (name: string): AskDisplayField => ({ name, label: name, type: 'confirm' })
const choice = (field: AskDisplayField): AskKeyboardChoiceTarget => ({ field, fieldIndex: 0 })
const field = choiceField('q', { allowCustom: true })
const ask = askOf([field])
const flat = { ask, choiceTarget: choice(field) }
const multi = { ask, choiceTarget: choice(choiceField('m', { multiple: true })) }
const patch = (patch: AskAnswers, fromPresetClick?: boolean) => ({ index: 0, patch, meta: fromPresetClick === undefined ? undefined : { fromPresetClick } })
const first = [patch({ q: 'q-a' }, false), { field: 'q', option: 0 }]
const custom = [{ custom: 'q' }]

describe('ask-dock keyboard model', () => {
  test('Ctrl/Cmd+Enter, stepper navigation + clamping, and Escape to Cancel', () => {
    const complete = { ask: askOf([textField('q')]), curAnswers: { q: 'x' } }
    for (const mods of [{ ctrl: true }, { meta: true }]) press(handleModifierEnter, 'Enter', complete, [{ submit: { q: 'x' } }], mods)
    const incomplete = { ...complete, ask: askOf([textField('q'), textField('r')]), isStepper: true, curStep: 1 }
    press(handleModifierEnter, 'Enter', incomplete, [{ advance: 1, answers: { q: 'x' } }], { ctrl: true })
    press(handleModifierEnter, 'Enter', { ask: askOf([confirm('c')]), isSingleConfirm: true, curAnswers: { c: 'true' } }, [], { ctrl: true })
    pass(handleModifierEnter, 'Enter', complete, { ctrl: true, alt: true })
    pass(handleModifierEnter, 'Enter', complete)
    pass(handleModifierEnter, 'a', complete, { ctrl: true })

    // Stepper navigation & clamping
    pass(handleStepNavigationKeys, 'ArrowRight', {})
    const stepper = { isStepper: true, lastStepIndex: 3, curStep: 2 }
    pass(handleStepNavigationKeys, 'ArrowRight', stepper, { shift: true })
    for (const [keys, step] of [[['ArrowLeft', 'PageUp', '['], 1], [['ArrowRight', 'PageDown', ']'], 3]] as const) {
      for (const key of keys) press(handleStepNavigationKeys, key, stepper, [{ step }])
    }
    for (const [curStep, key] of [[0, 'ArrowLeft'], [2, 'ArrowRight']] as const) {
      press(handleStepNavigationKeys, key, { isStepper: true, lastStepIndex: 2, curStep }, [{ step: curStep }])
    }

    // Escape to Cancel
    const button = document.body.appendChild(Object.assign(document.createElement('button'), { className: 'ask-dock-cancel' }))
    const elsewhere = { targetEl: document.body, cancelBtnRef: { current: button } }
    try {
      press(handleEscapeToCancel, 'Escape', elsewhere, [])
      assert.ok(document.activeElement === button)
      press(handleEscapeToCancel, 'Escape', { ...elsewhere, targetEl: button }, [], {}, true, false)
      button.disabled = true
      press(handleEscapeToCancel, 'Escape', elsewhere, [], {}, true, false)
      pass(handleEscapeToCancel, 'Escape', { sourceOrigin: 'window', cancelBtnRef: elsewhere.cancelBtnRef })
      pass(handleEscapeToCancel, 'Escape', elsewhere, { shift: true })
    } finally { button.remove() }
  })

  test('digits pick/toggle choice presets, open Other, and handle stepper/multi-select', () => {
    press(selectChoiceByDigit, '1', flat, first)
    press(selectChoiceByDigit, '1', { ...flat, ask: askOf([field, textField('r')]), isStepper: true }, [patch({ q: 'q-a' }, true)])
    press(selectChoiceByDigit, '2', { ...flat, isStepper: true }, [patch({ q: 'q-b' }, true), { field: 'q', option: 1 }])
    press(selectChoiceByDigit, '3', flat, custom)
    pass(selectChoiceByDigit, '3', { ask, choiceTarget: choice(choiceField('s')) })
    pass(selectChoiceByDigit, '4', flat)
    pass(selectChoiceByDigit, '1', flat, { shift: true })
    pass(selectChoiceByDigit, '1', { ask })
    const selected = { ...multi, curAnswers: { m: ['m-a', 'free text'] } }
    press(selectChoiceByDigit, '1', selected, [patch({ m: ['free text'] }), { field: 'm', option: 0 }])
    press(selectChoiceByDigit, '2', selected, [patch({ m: ['m-a', 'm-b', 'free text'] }), { field: 'm', option: 1 }])
  })

  test('ArrowDown/Up choice/step focus, Enter advance, confirm 1/2 focus, and canWindowAskShortcutHandle', () => {
    const radio = document.createElement('button')
    radio.setAttribute('role', 'radio')
    pass(handleArrowKeys, 'ArrowDown', { ...flat, targetEl: radio })
    pass(handleArrowKeys, 'Enter', flat)
    press(handleArrowKeys, 'ArrowDown', flat, first)
    press(handleArrowKeys, 'ArrowDown', { ...flat, curAnswers: { q: 'q-b' } }, custom)
    press(handleArrowKeys, 'ArrowUp', flat, custom)
    const preset = { ask, choiceTarget: choice(choiceField('q')), curAnswers: { q: 'q-a' } }
    press(handleArrowKeys, 'ArrowUp', preset, [patch({ q: 'q-b' }, false), { field: 'q', option: 1 }])
    press(handleArrowKeys, 'ArrowDown', multi, [{ field: 'm', option: 0 }])
    press(handleArrowKeys, 'ArrowUp', multi, [{ field: 'm', option: 1 }])
    press(handleArrowKeys, 'ArrowDown', { ask, sourceOrigin: 'window', curStep: 2 }, [{ focus: 2 }])
    const formEl = document.createElement('form')
    press(handleArrowKeys, 'ArrowUp', { ask, formEl, targetEl: formEl, curStep: 1 }, [{ focus: 1 }])
    press(handleArrowKeys, 'ArrowDown', { ask, formEl, targetEl: document.createElement('span'), curStep: 1 }, [], {}, true, false)

    // Enter advance
    const plain = { curStep: 1, curAnswers: { q: 'x' } }
    press(handleEnterAdvance, 'Enter', plain, [{ advance: 1, answers: { q: 'x' } }])
    const roleBtn = document.createElement('div')
    roleBtn.setAttribute('role', 'button')
    for (const targetEl of [document.createElement('a'), roleBtn.appendChild(document.createElement('span'))]) pass(handleEnterAdvance, 'Enter', { targetEl })
    pass(handleEnterAdvance, 'Enter', plain, { shift: true })
    pass(handleEnterAdvance, 'a', plain)

    // Confirm buttons 1/2
    const cForm = document.createElement('form')
    cForm.innerHTML = '<div class="ask-dock-step-panel"><div class="ask-dock-confirm-actions"><button disabled>Reject</button><button>Approve</button><button>Other</button></div></div>'
    document.body.appendChild(cForm)
    try {
      const state = { ask: askOf([confirm('c')]), formEl: cForm }
      const buttons = cForm.querySelectorAll<HTMLButtonElement>('.ask-dock-confirm-actions button:not(:disabled)')
      for (const index of [0, 1]) {
        press(focusConfirmButtonByDigit, String(index + 1), state, [])
        assert.ok(document.activeElement === buttons[index])
      }
      pass(focusConfirmButtonByDigit, '1', { ...state, choiceTarget: choice(choiceField('q')) })
      pass(focusConfirmButtonByDigit, '1', state, { shift: true })
      pass(focusConfirmButtonByDigit, '3', state)
      pass(focusConfirmButtonByDigit, '1', { ...state, ask: askOf([confirm('c1'), confirm('c2')]) })
      pass(focusConfirmButtonByDigit, '1', { ...state, isStepper: true, curStep: 1 })
    } finally { cForm.remove() }

    // canWindowAskShortcutHandle
    const f2 = document.createElement('form'); const innerBtn = document.createElement('button'); f2.appendChild(innerBtn)
    const emptyTa = Object.assign(document.createElement('textarea'), { value: '' }); emptyTa.setAttribute('data-composer-draft-managed', 'true')
    const dirtyTa = Object.assign(document.createElement('textarea'), { value: 'typing reply' }); dirtyTa.setAttribute('data-composer-draft-managed', 'true')
    const timeline = Object.assign(document.createElement('div'), { className: 'timeline-scroll', tabIndex: 0 })
    assert.deepEqual(
      [canWindowAskShortcutHandle(null, f2), canWindowAskShortcutHandle(document.body, f2), canWindowAskShortcutHandle(innerBtn, f2), canWindowAskShortcutHandle(emptyTa, f2), canWindowAskShortcutHandle(dirtyTa, f2), canWindowAskShortcutHandle(timeline, f2), canWindowAskShortcutHandle(document.body, null)],
      [true, true, true, true, false, false, false],
    )
  })
})
