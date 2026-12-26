/**
 * AskCard 自定义 hook 装配测试（createAnswerActions + useAskCardSubmission）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { useStore } from 'zustand'
import type { AskAnswers, AskSpec } from '@helmx/protocol'
import { AskDrafts } from '../src/conversation/ask-dock/ask-drafts.js'
import type { AskDisplaySpec, AskDisplayField } from '../src/conversation/ask-dock/schema-model.js'
import { createAnswerActions, useAskCardSubmission, type AskCardSubmission, type AskSubmitting } from '../src/conversation/ask-dock-model.js'
import { ensureHappyDom, flushMacrotask, mountDomRoot, resetHappyDom, type MountedDomRoot } from './helpers/dom-harness.js'
import { jsonOk, stubFetch } from './helpers/fetch-stub.js'
import { deferred, makeAsk } from './helpers/fixtures.js'

ensureHappyDom()
const e = React.createElement

let mounted: MountedDomRoot | undefined
let restoreFetch: (() => void) | undefined
let posts: Array<{ url: string; body: Record<string, unknown> }> = []

function installFetch(responder: () => Promise<Response> = () => Promise.resolve(jsonOk({ ok: true }))): void {
  restoreFetch?.()
  posts = []
  restoreFetch = stubFetch(async (input, init) => {
    if ((init?.method ?? 'GET') === 'POST') {
      posts.push({ url: String(input), body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown> })
      return responder()
    }
    return jsonOk([])
  })
}

const mount = async (el: React.ReactElement) => { mounted?.unmount(); mounted = await mountDomRoot(el) }

afterEach(() => {
  mounted?.unmount(); mounted = undefined
  restoreFetch?.(); restoreFetch = undefined
  resetHappyDom()
})

const choiceField = (name: string, opts: { multiple?: boolean; allowCustom?: boolean } = {}): AskDisplayField => ({
  name, label: name, type: 'choice', required: true, options: [{ value: `${name}-a`, label: 'A' }, { value: `${name}-b`, label: 'B' }], ...opts,
})
const textField = (name: string): AskDisplayField => ({ name, label: name, type: 'text', required: true })
const askOf = (id: string, fields: AskDisplayField[], expectedStateSeq?: number): AskDisplaySpec =>
  ({ ...makeAsk({ id, title: id, kind: 'question', createdAt: 0, expectedStateSeq }), fields })

async function mountAnswers(opts: { ask: AskDisplaySpec; isStepper?: boolean; isSingleConfirm?: boolean; isSingleQuickChoice?: boolean; submitting?: AskSubmitting }) {
  const draft = new AskDrafts().get(opts.ask)
  draft.setState({ submitting: opts.submitting ?? null })
  const probe = { draft, api: undefined as unknown as ReturnType<typeof createAnswerActions> & { answers: AskAnswers; activeStep: number }, submits: [] as AskAnswers[], focusedSteps: [] as number[] }
  function Harness(): null {
    const [activeStep, setActiveStep] = React.useState(0)
    const answers = useStore(draft, state => state.answers)
    const api = createAnswerActions({
      draft, ask: opts.ask, isStepper: opts.isStepper ?? false, isSingleConfirm: opts.isSingleConfirm ?? false,
      isSingleQuickChoice: opts.isSingleQuickChoice ?? false, lastStepIndex: Math.max(0, opts.ask.fields.length - 1),
      submitAnswers: async (p) => { probe.submits.push(p) },
      focusStepPrimaryControl: (i) => { probe.focusedSteps.push(i); return true }, setActiveStep,
    })
    probe.api = { ...api, activeStep, answers }
    return null
  }
  await mount(e(Harness))
  return probe
}

async function mountSubmission(opts: { hasNextPendingAsk?: boolean; ask?: AskSpec } = {}) {
  const drafts = new AskDrafts()
  const probe = { api: undefined as unknown as AskCardSubmission, formRef: { current: null } as React.RefObject<HTMLFormElement | null>, focusReturns: [] as number[] }
  function Harness() {
    const formRef = React.useRef<HTMLFormElement | null>(null)
    probe.formRef = formRef
    probe.api = useAskCardSubmission({
      drafts, ask: opts.ask ?? askOf('ask-1', [textField('t')], 7),
      hasNextPendingAsk: opts.hasNextPendingAsk ?? false,
      formRef, onFocusReturn: () => probe.focusReturns.push(1),
    })
    return e('form', { ref: formRef, className: 'ask-dock', tabIndex: -1 }, e('input', { className: 'ask-dock-input' }))
  }
  await mount(e(Harness))
  return probe
}

describe('createAnswerActions', () => {
  test('applyFieldPatch defaults & synchronous store, stepper preset advance, and advanceOrSubmitFromStep', async () => {
    const p1 = await mountAnswers({ ask: { ...askOf('ask-1', [textField('q'), choiceField('m', { multiple: true })]), initialValues: { q: 'prefilled', m: ['m-b'] } } })
    assert.deepEqual(p1.api.answers, { q: 'prefilled', m: ['m-b'] })
    let ret: AskAnswers = {}
    act(() => { ret = p1.api.applyFieldPatch(0, { q: 'typed' }) })
    assert.deepEqual([ret, p1.draft.getState().answers, p1.api.answers, p1.submits], [{ q: 'typed', m: ['m-b'] }, { q: 'typed', m: ['m-b'] }, { q: 'typed', m: ['m-b'] }, []])

    const p2 = await mountAnswers({ ask: askOf('ask-2', [choiceField('q'), textField('r')]), isStepper: true })
    act(() => p2.api.applyFieldPatch(0, { q: 'q-a' }))
    assert.equal(p2.api.activeStep, 0)
    act(() => p2.api.applyFieldPatch(0, { q: 'q-b' }, { fromPresetClick: true }))
    assert.equal(p2.api.activeStep, 1)
    act(() => p2.api.applyFieldPatch(1, { r: 'x' }, { fromPresetClick: true }))
    assert.equal(p2.api.activeStep, 1)

    const p3 = await mountAnswers({ ask: askOf('ask-3', [choiceField('q'), textField('r')]), isStepper: true })
    act(() => { p3.api.applyFieldPatch(0, { q: 'q-a' }); p3.api.advanceOrSubmitFromStep(0, p3.draft.getState().answers) })
    assert.deepEqual([p3.api.activeStep, p3.submits], [1, []])
    act(() => { p3.api.applyFieldPatch(1, { r: 'x' }); p3.api.advanceOrSubmitFromStep(1, p3.draft.getState().answers) })
    assert.deepEqual(p3.submits, [{ q: 'q-a', r: 'x' }])
  })

  test('non-stepper focus, submitSingleOption, single-confirm/quick-choice, and submitForm guards', async () => {
    const p4 = await mountAnswers({ ask: askOf('ask-4', [textField('t1'), textField('t2')]) })
    act(() => { p4.api.applyFieldPatch(0, { t1: 'x' }); p4.api.advanceOrSubmitFromStep(0, p4.draft.getState().answers) })
    assert.deepEqual([p4.focusedSteps, p4.submits], [[1], []])
    act(() => { p4.api.applyFieldPatch(1, { t2: 'y' }); p4.api.enterNextOrSubmit(1) })
    assert.deepEqual(p4.submits, [{ t1: 'x', t2: 'y' }])

    const p5 = await mountAnswers({ ask: askOf('ask-5', [choiceField('q')]) })
    act(() => p5.api.submitSingleOption(0, 'q', 'q-b'))
    assert.deepEqual([p5.submits, p5.api.answers], [[{ q: 'q-b' }], { q: 'q-b' }])

    const confirm = await mountAnswers({ ask: askOf('ask-6', [{ name: 'c', label: 'c', type: 'confirm' }]), isSingleConfirm: true })
    act(() => confirm.api.applyFieldPatch(0, { c: 'true' }))
    act(() => { confirm.api.submitForm(); confirm.api.advanceOrSubmitFromStep(0, { c: 'true' }) })
    assert.deepEqual(confirm.submits, [{ c: 'true' }])

    const quick = await mountAnswers({ ask: askOf('ask-7', [{ ...choiceField('q'), allowCustom: true }]), isSingleQuickChoice: true })
    act(() => quick.api.applyFieldPatch(0, { q: 'free text' }))
    assert.deepEqual(quick.submits, [])
    act(() => quick.api.applyFieldPatch(0, { q: 'q-a' }, { fromPresetClick: true }))
    assert.deepEqual(quick.submits, [{ q: 'q-a' }])

    const ask = askOf('ask-8', [textField('t1'), textField('t2')])
    const busy = await mountAnswers({ ask })
    act(() => { busy.api.applyFieldPatch(0, { t1: 'x' }); void busy.api.submitForm() })
    assert.deepEqual(busy.submits, [])
    act(() => { busy.api.applyFieldPatch(1, { t2: 'y' }); void busy.api.submitForm() })
    assert.deepEqual(busy.submits, [{ t1: 'x', t2: 'y' }])

    const inflight = await mountAnswers({ ask, submitting: 'answer' })
    act(() => { void inflight.api.submitForm(); inflight.api.advanceOrSubmitFromStep(0, { t1: 'x', t2: 'y' }) })
    assert.deepEqual(inflight.submits, [])
  })
})

describe('useAskCardSubmission', () => {
  test('answer posts CAS watermark, locks in-flight, returns focus on last card; 500 stays retryable', async () => {
    const gate = deferred<Response>()
    installFetch(() => gate.promise)
    const p1 = await mountSubmission()
    p1.formRef.current?.focus()
    assert.ok(document.activeElement === p1.formRef.current)
    let pending!: Promise<void>
    act(() => { pending = p1.api.submitAnswers({ t: 'x' }) })
    assert.deepEqual(posts, [{ url: '/api/asks/ask-1/answer', body: { answers: { t: 'x' }, expectedStateSeq: 7 } }])
    assert.equal(p1.api.draft.getState().submitting, 'answer')
    await flushMacrotask(0)
    assert.deepEqual([p1.api.state.submitting, p1.focusReturns], ['answer', []])
    await act(async () => { gate.resolve(jsonOk({ ok: true })); await pending })
    assert.deepEqual([p1.api.state.submitting, p1.api.draft.getState().submitting, p1.api.state.error, p1.focusReturns], [null, null, null, [1]])

    installFetch(() => Promise.resolve(jsonOk({ error: { code: 'internal_error', message: 'temporary outage' } }, 500)))
    const p2 = await mountSubmission()
    p2.formRef.current?.focus()
    await act(async () => p2.api.submitAnswers({ t: 'x' }))
    assert.deepEqual([p2.api.state.error, p2.api.state.submitting, p2.api.state.locked, p2.focusReturns], ['temporary outage', null, false, []])
    await act(async () => p2.api.submitAnswers({ t: 'x' }))
    assert.equal(posts.length, 2)
  })

  test('P1-5 409 lock/unlock, cancel flow, and focus-return guards for stacked/external focus', async () => {
    installFetch(() => Promise.resolve(jsonOk({ error: { code: 'ask_state_conflict', message: 'state moved on' } }, 409)))
    let p = await mountSubmission({ ask: askOf('ask-lock', [textField('t')], 7) })
    await act(async () => p.api.submitAnswers({ t: 'x' }))
    assert.deepEqual([p.api.state.error, p.api.state.locked, posts.length], ['state moved on', true, 1])
    await act(async () => p.api.submitAnswers({ t: 'x' }))
    assert.equal(posts.length, 1)

    installFetch(() => Promise.resolve(jsonOk({ error: { code: 'ask_already_settled', message: 'already settled' } }, 409)))
    p = await mountSubmission({ ask: askOf('ask-lock', [textField('t')], 8) })
    assert.equal(p.api.state.locked, false)
    await act(async () => p.api.submitAnswers({ t: 'y' }))
    assert.deepEqual([p.api.state.locked, posts.length], [true, 1])

    // Cancel clears error, tracks in-flight kind, and returns focus
    installFetch()
    let cancelP!: Promise<void>
    act(() => { cancelP = p.api.cancel() })
    assert.deepEqual([p.api.draft.getState().submitting, p.api.state.error], ['cancel', null])
    await act(async () => cancelP)
    assert.deepEqual(posts, [{ url: '/api/asks/ask-lock/cancel', body: {} }])
    assert.deepEqual([p.api.state.submitting, p.focusReturns], [null, [1]])

    // Focus-return guards
    const stacked = await mountSubmission({ hasNextPendingAsk: true })
    stacked.formRef.current?.focus()
    await act(async () => stacked.api.submitAnswers({ t: 'x' }))
    assert.deepEqual(stacked.focusReturns, [])

    const outside = document.createElement('input')
    document.body.appendChild(outside)
    try {
      outside.focus()
      const held = await mountSubmission()
      assert.ok(document.activeElement === outside)
      await act(async () => held.api.submitAnswers({ t: 'x' }))
      assert.deepEqual(held.focusReturns, [])
    } finally { outside.remove() }
  })
})
