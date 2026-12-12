/**
 * AskCard 自定义 hook 装配测试（useAskCardAnswers + useAskCardSubmission）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { AskAnswers, AskFieldSpec, AskSpec } from '@helmx/protocol'
import { useAskCardAnswers, type AskCardAnswers } from '../src/conversation/ask-dock/use-ask-card-answers.js'
import {
  useAskCardSubmission,
  type AskCardSubmission,
  type AskSubmitting,
} from '../src/conversation/ask-dock/use-ask-card-submission.js'
import {
  ensureHappyDom,
  flushMacrotask,
  mountDomRoot,
  resetHappyDom,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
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
    const url = String(input)
    if ((init?.method ?? 'GET') === 'POST') {
      posts.push({
        url,
        body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string,
        unknown>,
      })
      return responder()
    }
    return jsonOk([])
  })
}

async function mount(element: React.ReactElement): Promise<void> {
  mounted?.unmount()
  mounted = await mountDomRoot(element)
}

afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  restoreFetch?.()
  restoreFetch = undefined
  resetHappyDom()
})

const choiceField = (name: string, opts: { multiple?: boolean; allowCustom?: boolean } = {}): AskFieldSpec => ({
  name,
  label: name,
  type: 'choice',
  required: true,
  options: [
    { value: `${name}-a`, label: 'A' },
    { value: `${name}-b`, label: 'B' },
  ],
  ...opts,
})
const textField = (name: string): AskFieldSpec => ({ name, label: name, type: 'text', required: true })
const askOf = (id: string, fields: AskFieldSpec[], expectedStateSeq?: number): AskSpec =>
  makeAsk({
    id,
    title: id,
    kind: 'question',
    fields,
    createdAt: 0,
    ...(expectedStateSeq !== undefined ? { expectedStateSeq } : {}),
  })

interface AnswersHarnessProps {
  ask: AskSpec
  isStepper: boolean
  isSingleConfirm: boolean
  isSingleQuickChoice: boolean
  submitting: AskSubmitting
  submitAnswers: (payload: AskAnswers) => Promise<void>
  focusStepPrimaryControl: (stepIndex: number) => boolean
  onApi: (api: AskCardAnswers & { activeStep: number }) => void
}

function AnswersHarness(props: AnswersHarnessProps): null {
  const [activeStep, setActiveStep] = React.useState(0)
  const submittingRef = React.useRef<AskSubmitting>(props.submitting)
  submittingRef.current = props.submitting
  const api = useAskCardAnswers({
    ask: props.ask,
    isStepper: props.isStepper,
    isSingleConfirm: props.isSingleConfirm,
    isSingleQuickChoice: props.isSingleQuickChoice,
    lastStepIndex: Math.max(0, props.ask.fields.length - 1),
    submittingRef,
    submitAnswers: props.submitAnswers,
    focusStepPrimaryControl: props.focusStepPrimaryControl,
    setActiveStep,
  })
  props.onApi({ ...api, activeStep })
  return null
}

interface AnswersProbe {
  api: AskCardAnswers & { activeStep: number }
  submits: AskAnswers[]
  focusedSteps: number[]
}

async function mountAnswers(options: {
  ask: AskSpec
  isStepper?: boolean
  isSingleConfirm?: boolean
  isSingleQuickChoice?: boolean
  submitting?: AskSubmitting
}): Promise<AnswersProbe> {
  const probe: AnswersProbe = { api: undefined as unknown as AnswersProbe['api'], submits: [], focusedSteps: [] }
  await mount(
    e(AnswersHarness, {
      ask: options.ask,
      isStepper: options.isStepper ?? false,
      isSingleConfirm: options.isSingleConfirm ?? false,
      isSingleQuickChoice: options.isSingleQuickChoice ?? false,
      submitting: options.submitting ?? null,
      submitAnswers: async (payload) => {
        probe.submits.push(payload)
      },
      focusStepPrimaryControl: (stepIndex) => {
        probe.focusedSteps.push(stepIndex)
        return true
      },
      onApi: (api) => {
        probe.api = api
      },
    }),
  )
  return probe
}

describe('useAskCardAnswers', () => {
  test('applyFieldPatch mirrors the patch into answersRef synchronously and pre-fills defaults', async () => {
    const probe = await mountAnswers({
      ask: askOf('ask-1', [
        { ...textField('q'), defaultValue: 'prefilled' },
        { ...choiceField('m', { multiple: true }), defaultValue: ['m-b'] },
      ]),
    })
    assert.deepEqual(probe.api.answers, { q: 'prefilled', m: ['m-b'] })
    let returned: AskAnswers = {}
    act(() => {
      returned = probe.api.applyFieldPatch(0, { q: 'typed' })
    })
    assert.deepEqual(returned, { q: 'typed', m: ['m-b'] })
    assert.deepEqual(probe.api.answersRef.current, { q: 'typed', m: ['m-b'] })
    assert.deepEqual(probe.api.answers, { q: 'typed', m: ['m-b'] })
    assert.deepEqual(probe.submits, [])
  })

  test('stepper single-select preset click jumps to the next unanswered step; non-preset patches stay put', async () => {
    const probe = await mountAnswers({ ask: askOf('ask-2', [choiceField('q'), textField('r')]), isStepper: true })
    act(() => probe.api.applyFieldPatch(0, { q: 'q-a' }))
    assert.equal(probe.api.activeStep, 0)
    act(() => probe.api.applyFieldPatch(0, { q: 'q-b' }, { fromPresetClick: true }))
    assert.equal(probe.api.activeStep, 1)
    act(() => probe.api.applyFieldPatch(1, { r: 'x' }, { fromPresetClick: true }))
    assert.equal(probe.api.activeStep, 1)
  })

  test('advanceOrSubmitFromStep walks unanswered steps, submits once complete, and never moves while a request is in flight', async () => {
    const probe = await mountAnswers({ ask: askOf('ask-3', [choiceField('q'), textField('r')]), isStepper: true })
    act(() => {
      probe.api.applyFieldPatch(0, { q: 'q-a' })
      probe.api.advanceOrSubmitFromStep(0, probe.api.answersRef.current)
    })
    assert.equal(probe.api.activeStep, 1)
    assert.deepEqual(probe.submits, [])
    act(() => {
      probe.api.applyFieldPatch(1, { r: 'x' })
      probe.api.advanceOrSubmitFromStep(1, probe.api.answersRef.current)
    })
    assert.deepEqual(probe.submits, [{ q: 'q-a', r: 'x' }])
  })

  test('non-stepper advance focuses the first missing required field instead of submitting', async () => {
    const probe = await mountAnswers({ ask: askOf('ask-4', [textField('t1'), textField('t2')]) })
    act(() => {
      probe.api.applyFieldPatch(0, { t1: 'x' })
      probe.api.advanceOrSubmitFromStep(0, probe.api.answersRef.current)
    })
    assert.deepEqual(probe.focusedSteps, [1])
    assert.deepEqual(probe.submits, [])
    act(() => {
      probe.api.applyFieldPatch(1, { t2: 'y' })
      probe.api.enterNextOrSubmit(1)
    })
    assert.deepEqual(probe.submits, [{ t1: 'x', t2: 'y' }])
  })

  test('submitSingleOption picks the option then advances or submits in one go', async () => {
    const probe = await mountAnswers({ ask: askOf('ask-5', [choiceField('q')]) })
    act(() => probe.api.submitSingleOption(0, 'q', 'q-b'))
    assert.deepEqual(probe.submits, [{ q: 'q-b' }])
    assert.deepEqual(probe.api.answers, { q: 'q-b' })
  })

  test('single-confirm submits the confirm patch alone; single quick-choice submits only on a preset click', async () => {
    const confirm = await mountAnswers({
      ask: askOf('ask-6', [{ name: 'c', label: 'c', type: 'confirm' }]),
      isSingleConfirm: true,
    })
    act(() => confirm.api.applyFieldPatch(0, { c: 'true' }))
    assert.deepEqual(confirm.submits, [{ c: 'true' }])
    act(() => {
      confirm.api.submitForm()
      confirm.api.advanceOrSubmitFromStep(0, { c: 'true' })
    })
    assert.equal(confirm.submits.length, 1)

    const quick = await mountAnswers({
      ask: askOf('ask-7', [{ ...choiceField('q'), allowCustom: true }]),
      isSingleQuickChoice: true,
    })
    act(() => quick.api.applyFieldPatch(0, { q: 'free text' }))
    assert.deepEqual(quick.submits, [])
    act(() => quick.api.applyFieldPatch(0, { q: 'q-a' }, { fromPresetClick: true }))
    assert.deepEqual(quick.submits, [{ q: 'q-a' }])
  })

  test('submitForm is guarded by in-flight requests and missing required fields', async () => {
    const ask = askOf('ask-8', [textField('t1'), textField('t2')])
    const busy = await mountAnswers({ ask })
    act(() => {
      busy.api.applyFieldPatch(0, { t1: 'x' })
      void busy.api.submitForm()
    })
    assert.deepEqual(busy.submits, [])

    const inflight = await mountAnswers({ ask, submitting: 'answer' })
    act(() => {
      void inflight.api.submitForm()
      inflight.api.advanceOrSubmitFromStep(0, { t1: 'x', t2: 'y' })
    })
    assert.deepEqual(inflight.submits, [])

    act(() => {
      busy.api.applyFieldPatch(1, { t2: 'y' })
      void busy.api.submitForm()
    })
    assert.deepEqual(busy.submits, [{ t1: 'x', t2: 'y' }])
  })
})

interface SubmissionProbe {
  api: AskCardSubmission
  formRef: React.RefObject<HTMLFormElement | null>
  focusReturns: number[]
}

function SubmissionHarness(props: {
  ask: AskSpec
  hasNextPendingAsk: boolean
  onFocusReturn?: () => void
  onApi: (api: AskCardSubmission, formRef: React.RefObject<HTMLFormElement | null>) => void
}): React.ReactElement {
  const formRef = React.useRef<HTMLFormElement | null>(null)
  props.onApi(
    useAskCardSubmission({
      ask: props.ask,
      formRef,
      hasNextPendingAsk: props.hasNextPendingAsk,
      onFocusReturn: props.onFocusReturn,
    }),
    formRef,
  )
  return e('form', { ref: formRef, className: 'ask-dock', tabIndex: -1 }, e('input', { className: 'ask-dock-input' }))
}

async function mountSubmission(options: { hasNextPendingAsk?: boolean; ask?: AskSpec } = {}): Promise<SubmissionProbe> {
  const probe: SubmissionProbe = {
    api: undefined as unknown as AskCardSubmission,
    formRef: { current: null },
    focusReturns: [],
  }
  await mount(
    e(SubmissionHarness, {
      ask: options.ask ?? askOf('ask-1', [textField('t')], 7),
      hasNextPendingAsk: options.hasNextPendingAsk ?? false,
      onFocusReturn: () => probe.focusReturns.push(1),
      onApi: (api, formRef) => {
        probe.api = api
        probe.formRef = formRef
      },
    }),
  )
  return probe
}

describe('useAskCardSubmission', () => {
  test('answer posts the payload with the expectedStateSeq CAS watermark, locks while in flight, and returns focus for the last card', async () => {
    const gate = deferred<Response>()
    installFetch(() => gate.promise)
    const probe = await mountSubmission()
    probe.formRef.current?.focus()
    assert.ok(document.activeElement === probe.formRef.current)
    let pending: Promise<void> = Promise.resolve()
    act(() => {
      pending = probe.api.submitAnswers({ t: 'x' })
    })
    assert.deepEqual(posts, [{ url: '/api/asks/ask-1/answer', body: { answers: { t: 'x' }, expectedStateSeq: 7 } }])
    assert.equal(probe.api.submittingRef.current, 'answer')
    await flushMacrotask(0)
    assert.equal(probe.api.submitting, 'answer')
    assert.deepEqual(probe.focusReturns, [])
    await act(async () => {
      gate.resolve(jsonOk({ ok: true }))
      await pending
    })
    assert.equal(probe.api.submitting, null)
    assert.equal(probe.api.submittingRef.current, null)
    assert.equal(probe.api.error, null)
    assert.deepEqual(probe.focusReturns, [1])
  })

  test('a rejected retryable 500 request surfaces its message in place, releases the lock, and allows retry', async () => {
    installFetch(() => Promise.resolve(jsonOk({ error: { code: 'internal_error', message: 'temporary outage' } }, 500)))
    const probe = await mountSubmission()
    probe.formRef.current?.focus()
    await act(async () => probe.api.submitAnswers({ t: 'x' }))
    assert.equal(probe.api.error, 'temporary outage')
    assert.equal(probe.api.submitting, null)
    assert.equal(probe.api.submitLocked, false)
    assert.deepEqual(probe.focusReturns, [])
    await act(async () => probe.api.submitAnswers({ t: 'x' }))
    assert.equal(probe.api.error, 'temporary outage')
    assert.equal(posts.length, 2)
  })

  test('P1-5：409 ask_state_conflict / ask_already_settled locks submission for that (ask.id, expectedStateSeq), unlocks on seq update, and keeps cancel enabled', async () => {
    installFetch(() => Promise.resolve(jsonOk(
      { error: { code: 'ask_state_conflict', message: 'state moved on' } },
      409,
    )))
    let probe = await mountSubmission({ ask: askOf('ask-lock', [textField('t')], 7) })
    await act(async () => probe.api.submitAnswers({ t: 'x' }))
    assert.equal(probe.api.error, 'state moved on')
    assert.equal(probe.api.submitLocked, true)
    assert.equal(posts.length, 1)

    await act(async () => probe.api.submitAnswers({ t: 'x' }))
    assert.equal(posts.length, 1)

    installFetch(() => Promise.resolve(jsonOk(
      { error: { code: 'ask_already_settled', message: 'already settled' } },
      409,
    )))
    probe = await mountSubmission({ ask: askOf('ask-lock', [textField('t')], 8) })
    assert.equal(probe.api.submitLocked, false)
    await act(async () => probe.api.submitAnswers({ t: 'y' }))
    assert.equal(probe.api.submitLocked, true)
    assert.equal(posts.length, 1)

    installFetch()
    await act(async () => probe.api.cancel())
    assert.deepEqual(posts, [{ url: '/api/asks/ask-lock/cancel', body: {} }])
  })

  test('cancel goes through the cancel endpoint, tracks its own in-flight kind, and clears a previous error', async () => {
    installFetch(() => Promise.resolve(jsonOk(
      { error: { code: 'ask_state_conflict', message: 'state moved on' } },
      409,
    )))
    const probe = await mountSubmission()
    await act(async () => probe.api.submitAnswers({ t: 'x' }))
    assert.notEqual(probe.api.error, null)
    installFetch()
    let pending: Promise<void> = Promise.resolve()
    act(() => {
      pending = probe.api.cancel()
    })
    assert.equal(probe.api.submittingRef.current, 'cancel')
    assert.equal(probe.api.error, null)
    await act(async () => pending)
    assert.deepEqual(posts, [{ url: '/api/asks/ask-1/cancel', body: {} }])
    assert.equal(probe.api.submitting, null)
    assert.deepEqual(probe.focusReturns, [1])
  })

  test('focus is returned only for the last pending card and only when focus is neutral or inside the card', async () => {
    installFetch()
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
    } finally {
      outside.remove()
    }
  })
})
