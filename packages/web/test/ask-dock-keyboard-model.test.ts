/**
 * AskCard 纯键盘处理器（ask-dock-keyboard-model.ts）单测。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import type { AskAnswers, AskSpec } from '@helmx/protocol'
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

function makeBridge(overrides: Partial<AskCardKeyboardBridge> = {}) {
  const log = {
    submits: [] as AskAnswers[],
    patches: [] as Array<[number, AskAnswers, { fromPresetClick?: boolean } | undefined]>,
    steps: [] as number[],
    focusedSteps: [] as number[],
    optionFocus: [] as Array<[string, number]>,
    customFocus: [] as string[],
    advances: [] as Array<[number, AskAnswers]>,
  }
  const kb: AskCardKeyboardBridge = {
    ask: askOf([]), isStepper: false, isSingleConfirm: false, lastStepIndex: 0,
    formEl: document.createElement('form'), targetEl: null, sourceOrigin: 'form',
    curStep: 0, curAnswers: {}, choiceTarget: undefined, cancelBtnRef: { current: null },
    setActiveStep: (u) => { log.steps.push(typeof u === 'function' ? u(kb.curStep) : u) },
    focusStepPrimaryControl: (i) => { log.focusedSteps.push(i); return true },
    submitAnswers: async (p) => { log.submits.push(p) },
    applyFieldPatch: (i, p, m) => { log.patches.push([i, p, m]); return { ...kb.curAnswers, ...p } },
    advanceOrSubmitFromStep: (i, c) => { log.advances.push([i, c]) },
    requestOptionFocus: (n, i) => { log.optionFocus.push([n, i]) },
    requestCustomFocus: (n) => { log.customFocus.push(n) },
    ...overrides,
  }
  return { kb, log }
}

describe('ask-dock keyboard model', () => {
  test('Ctrl/Cmd+Enter, stepper navigation + clamping, and Escape to Cancel', () => {
    const complete = makeBridge({ ask: askOf([textField('q')]), curAnswers: { q: 'x' } })
    const ce = keyEvent('Enter', { ctrl: true })
    assert.ok(handleModifierEnter(complete.kb, ce) && ce.defaultPrevented)
    assert.deepEqual([complete.log.submits, complete.log.advances], [[{ q: 'x' }], []])
    assert.equal(handleModifierEnter(complete.kb, keyEvent('Enter', { meta: true })), true)

    const inc = makeBridge({ ask: askOf([textField('q'), textField('r')]), isStepper: true, curStep: 1, curAnswers: { q: 'x' } })
    assert.equal(handleModifierEnter(inc.kb, keyEvent('Enter', { ctrl: true })), true)
    assert.deepEqual([inc.log.submits, inc.log.advances.map((a) => a[0])], [[], [1]])

    const sc = makeBridge({ ask: askOf([{ name: 'c', label: 'c', type: 'confirm' }]), isSingleConfirm: true, curAnswers: { c: 'true' } })
    assert.equal(handleModifierEnter(sc.kb, keyEvent('Enter', { ctrl: true })), true)
    assert.deepEqual([sc.log.submits, sc.log.advances], [[], []])

    for (const ev of [keyEvent('Enter', { ctrl: true, alt: true }), keyEvent('Enter'), keyEvent('a', { ctrl: true })]) {
      assert.equal(handleModifierEnter(complete.kb, ev), false)
      assert.equal(ev.defaultPrevented, false)
    }

    // Stepper navigation & clamping
    assert.equal(handleStepNavigationKeys(makeBridge().kb, keyEvent('ArrowRight')), false)
    for (const [key, expected] of [['ArrowLeft', 1], ['PageUp', 1], ['[', 1], ['ArrowRight', 3], ['PageDown', 3], [']', 3]] as const) {
      const b = makeBridge({ isStepper: true, lastStepIndex: 3, curStep: 2 })
      assert.ok(handleStepNavigationKeys(b.kb, keyEvent(key)) && b.log.steps[0] === expected)
    }
    const shifted = makeBridge({ isStepper: true, lastStepIndex: 3, curStep: 2 })
    assert.equal(handleStepNavigationKeys(shifted.kb, keyEvent('ArrowRight', { shift: true })), false)
    for (const [curStep, key, exp] of [[0, 'ArrowLeft', 0], [2, 'ArrowRight', 2]] as const) {
      const b = makeBridge({ isStepper: true, lastStepIndex: 2, curStep })
      handleStepNavigationKeys(b.kb, keyEvent(key))
      assert.deepEqual(b.log.steps, [exp])
    }

    // Escape to Cancel
    const cancelBtn = Object.assign(document.createElement('button'), { className: 'ask-dock-cancel' })
    document.body.appendChild(cancelBtn)
    try {
      const elsewhere = makeBridge({ targetEl: document.body, cancelBtnRef: { current: cancelBtn } })
      const e1 = keyEvent('Escape')
      assert.ok(handleEscapeToCancel(elsewhere.kb, e1) && e1.defaultPrevented && document.activeElement === cancelBtn)
      const e2 = keyEvent('Escape')
      assert.ok(handleEscapeToCancel(makeBridge({ targetEl: cancelBtn, cancelBtnRef: { current: cancelBtn } }).kb, e2) && !e2.defaultPrevented)
      cancelBtn.disabled = true
      const e3 = keyEvent('Escape')
      assert.ok(handleEscapeToCancel(makeBridge({ targetEl: document.body, cancelBtnRef: { current: cancelBtn } }).kb, e3) && !e3.defaultPrevented)
      assert.equal(handleEscapeToCancel(makeBridge({ sourceOrigin: 'window', cancelBtnRef: { current: cancelBtn } }).kb, keyEvent('Escape')), false)
      assert.equal(handleEscapeToCancel(elsewhere.kb, keyEvent('Escape', { shift: true })), false)
    } finally { cancelBtn.remove() }
  })

  test('digits pick/toggle choice presets, open Other, and handle stepper/multi-select', () => {
    const field = choiceField('q', { allowCustom: true })
    const ask = askOf([field])
    const target: AskKeyboardChoiceTarget = { field, fieldIndex: 0 }

    const flat = makeBridge({ ask, choiceTarget: target })
    const e1 = keyEvent('1')
    assert.ok(selectChoiceByDigit(flat.kb, e1) && e1.defaultPrevented)
    assert.deepEqual([flat.log.patches, flat.log.optionFocus], [[[0, { q: 'q-a' }, { fromPresetClick: false }]], [['q', 0]]])

    const stepper = makeBridge({ ask: askOf([field, textField('r')]), isStepper: true, choiceTarget: target })
    assert.equal(selectChoiceByDigit(stepper.kb, keyEvent('1')), true)
    assert.deepEqual([stepper.log.patches, stepper.log.optionFocus], [[[0, { q: 'q-a' }, { fromPresetClick: true }]], []])

    const stepLast = makeBridge({ ask, isStepper: true, choiceTarget: target })
    assert.equal(selectChoiceByDigit(stepLast.kb, keyEvent('2')), true)
    assert.deepEqual(stepLast.log.optionFocus, [['q', 1]])

    const custom = makeBridge({ ask, choiceTarget: target })
    const e3 = keyEvent('3')
    assert.ok(selectChoiceByDigit(custom.kb, e3) && e3.defaultPrevented)
    assert.deepEqual([custom.log.patches, custom.log.customFocus], [[], ['q']])

    assert.equal(selectChoiceByDigit(makeBridge({ ask, choiceTarget: { field: choiceField('s'), fieldIndex: 0 } }).kb, keyEvent('3')), false)
    assert.equal(selectChoiceByDigit(flat.kb, keyEvent('4')), false)
    assert.equal(selectChoiceByDigit(flat.kb, keyEvent('1', { shift: true })), false)
    assert.equal(selectChoiceByDigit(makeBridge({ ask }).kb, keyEvent('1')), false)

    const multi = makeBridge({ ask, choiceTarget: { field: choiceField('m', { multiple: true }), fieldIndex: 0 }, curAnswers: { m: ['m-a', 'free text'] } })
    assert.ok(selectChoiceByDigit(multi.kb, keyEvent('1')) && selectChoiceByDigit(multi.kb, keyEvent('2')))
    assert.deepEqual(multi.log.patches, [[0, { m: ['free text'] }, undefined], [0, { m: ['m-a', 'm-b', 'free text'] }, undefined]])
    assert.deepEqual(multi.log.optionFocus, [['m', 0], ['m', 1]])
  })

  test('ArrowDown/Up choice/step focus, Enter advance, confirm 1/2 focus, and canWindowAskShortcutHandle', () => {
    const field = choiceField('q', { allowCustom: true })
    const ask = askOf([field])
    const target: AskKeyboardChoiceTarget = { field, fieldIndex: 0 }

    const radio = document.createElement('button'); radio.setAttribute('role', 'radio')
    assert.equal(handleArrowKeys(makeBridge({ ask, choiceTarget: target, targetEl: radio }).kb, keyEvent('ArrowDown')), false)
    assert.equal(handleArrowKeys(makeBridge({ ask, choiceTarget: target }).kb, keyEvent('Enter')), false)

    const down = makeBridge({ ask, choiceTarget: target })
    const dEv = keyEvent('ArrowDown')
    assert.ok(handleArrowKeys(down.kb, dEv) && dEv.defaultPrevented)
    assert.deepEqual([down.log.patches, down.log.optionFocus], [[[0, { q: 'q-a' }, { fromPresetClick: false }]], [['q', 0]]])

    const wrapCustom = makeBridge({ ask, choiceTarget: target, curAnswers: { q: 'q-b' } })
    assert.equal(handleArrowKeys(wrapCustom.kb, keyEvent('ArrowDown')), true)
    assert.deepEqual([wrapCustom.log.patches, wrapCustom.log.customFocus], [[], ['q']])

    const upEmpty = makeBridge({ ask, choiceTarget: target })
    assert.equal(handleArrowKeys(upEmpty.kb, keyEvent('ArrowUp')), true)
    assert.deepEqual(upEmpty.log.customFocus, ['q'])

    const upNoCustom = makeBridge({ ask, choiceTarget: { field: choiceField('q'), fieldIndex: 0 }, curAnswers: { q: 'q-a' } })
    assert.ok(handleArrowKeys(upNoCustom.kb, keyEvent('ArrowUp')) && upNoCustom.log.patches[0]?.[1].q === 'q-b')

    const multi = makeBridge({ ask, choiceTarget: { field: choiceField('m', { multiple: true }), fieldIndex: 0 } })
    assert.ok(handleArrowKeys(multi.kb, keyEvent('ArrowDown')) && handleArrowKeys(multi.kb, keyEvent('ArrowUp')))
    assert.deepEqual([multi.log.patches, multi.log.optionFocus], [[], [['m', 0], ['m', 1]]])

    const winB = makeBridge({ ask, sourceOrigin: 'window', curStep: 2 })
    const wEv = keyEvent('ArrowDown')
    assert.ok(handleArrowKeys(winB.kb, wEv) && wEv.defaultPrevented && winB.log.focusedSteps[0] === 2)

    const form = document.createElement('form')
    const onForm = makeBridge({ ask, formEl: form, targetEl: form, curStep: 1 })
    handleArrowKeys(onForm.kb, keyEvent('ArrowUp'))
    assert.deepEqual(onForm.log.focusedSteps, [1])
    const onChild = makeBridge({ ask, formEl: form, targetEl: document.createElement('span'), curStep: 1 })
    const cEv = keyEvent('ArrowDown')
    assert.ok(handleArrowKeys(onChild.kb, cEv) && !cEv.defaultPrevented && onChild.log.focusedSteps.length === 0)

    // Enter advance
    const plain = makeBridge({ curStep: 1, curAnswers: { q: 'x' } })
    const enEv = keyEvent('Enter')
    assert.ok(handleEnterAdvance(plain.kb, enEv) && enEv.defaultPrevented)
    assert.deepEqual(plain.log.advances, [[1, { q: 'x' }]])
    const roleBtn = document.createElement('div'); roleBtn.setAttribute('role', 'button'); const nested = document.createElement('span'); roleBtn.appendChild(nested)
    for (const [b, ev] of [
      [makeBridge({ targetEl: document.createElement('a') }), keyEvent('Enter')],
      [makeBridge({ targetEl: nested }), keyEvent('Enter')],
      [plain, keyEvent('Enter', { shift: true })],
      [plain, keyEvent('a')],
    ] as const) assert.equal(handleEnterAdvance(b.kb, ev), false)

    // Confirm buttons 1/2
    const cForm = document.createElement('form')
    cForm.innerHTML = '<div class="ask-dock-step-panel"><div class="ask-dock-confirm-actions"><button disabled>Reject</button><button>Approve</button><button>Other</button></div></div>'
    document.body.appendChild(cForm)
    try {
      const cAsk = askOf([{ name: 'c', label: 'c', type: 'confirm' }])
      const btns = [...cForm.querySelectorAll<HTMLButtonElement>('.ask-dock-confirm-actions button:not(:disabled)')]
      const kb = makeBridge({ ask: cAsk, formEl: cForm }).kb
      const k1 = keyEvent('1')
      assert.ok(focusConfirmButtonByDigit(kb, k1) && k1.defaultPrevented && document.activeElement === btns[0])
      assert.ok(focusConfirmButtonByDigit(kb, keyEvent('2')) && document.activeElement === btns[1])
      assert.equal(focusConfirmButtonByDigit(makeBridge({ ask: cAsk, formEl: cForm, choiceTarget: { field: choiceField('q'), fieldIndex: 0 } }).kb, keyEvent('1')), false)
      assert.equal(focusConfirmButtonByDigit(kb, keyEvent('1', { shift: true })), false)
      assert.equal(focusConfirmButtonByDigit(kb, keyEvent('3')), false)
      assert.equal(focusConfirmButtonByDigit(makeBridge({ ask: askOf([{ name: 'c1', label: 'c1', type: 'confirm' }, { name: 'c2', label: 'c2', type: 'confirm' }]), formEl: cForm }).kb, keyEvent('1')), false)
      assert.equal(focusConfirmButtonByDigit(makeBridge({ ask: cAsk, formEl: cForm, isStepper: true, curStep: 1 }).kb, keyEvent('1')), false)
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
