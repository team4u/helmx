/**
 * Profile / template contract validators stay locked to the shared `MODEL_THINKING_LEVELS` and
 * `TEMPLATE_ID_PATTERN` single sources: a level added to (or removed from) the conversation contract
 * must be accepted (or rejected) by profiles, profile starters and templates alike, and the illegal
 * template id diagnostic must be derived from the pattern rather than a hand-copied regex.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import * as browserEntry from '../src/browser.js'
import {
  HelmxError,
  MODEL_THINKING_LEVELS,
  TEMPLATE_ID_PATTERN,
  assertTemplateId,
  codePointLength,
  illegalTemplateIdMessage,
  validateProfileInput,
  validateProfileStarters,
  validatePromptTemplate,
} from '../src/index.js'

const TIMEOUT = { timeout: 60_000 } as const

test('thinking levels: profiles, starters and templates accept exactly MODEL_THINKING_LEVELS', TIMEOUT, () => {
  assert.ok(MODEL_THINKING_LEVELS.length > 0)
  const unknown = `${MODEL_THINKING_LEVELS.at(-1)}-plus`
  const expectedList = MODEL_THINKING_LEVELS.join(' | ')

  for (const level of MODEL_THINKING_LEVELS) {
    assert.doesNotThrow(() => validateProfileInput({ id: 'p', thinkingLevel: level }), `profile ${level}`)
    assert.doesNotThrow(
      () => validateProfileStarters([{ label: 'l', prompt: 'p', thinkingLevel: level }]),
      `starter ${level}`,
    )
    assert.doesNotThrow(() => validatePromptTemplate({ id: 't', label: 'l', prompt: 'p', thinkingLevel: level }), `template ${level}`)
  }

  for (const [label, run] of [
    ['profile', () => validateProfileInput({ id: 'p', thinkingLevel: unknown })],
    ['starter', () => validateProfileStarters([{ label: 'l', prompt: 'p', thinkingLevel: unknown }])],
    ['template', () => validatePromptTemplate({ id: 't', label: 'l', prompt: 'p', thinkingLevel: unknown })],
  ] as const) {
    assert.throws(
      run,
      (err: unknown) =>
        err instanceof Error && err.message.includes('thinkingLevel') && err.message.includes(expectedList),
      `${label} must reject an unknown level with the full valid list`,
    )
  }
})

test('codePointLength: one canonical helper on both protocol entries', TIMEOUT, () => {
  assert.ok(browserEntry.codePointLength === codePointLength)
  assert.equal(codePointLength(''), 0)
  assert.equal(codePointLength('ab'), 2)
  assert.equal(codePointLength('😀ab'), 3)
})

test('assertTemplateId: 400 validation_error with a diagnostic derived from TEMPLATE_ID_PATTERN', TIMEOUT, () => {
  assert.doesNotThrow(() => assertTemplateId('code-review'))
  assert.doesNotThrow(() => assertTemplateId('a'))

  assert.equal(illegalTemplateIdMessage('Bad Id'), `illegal template id: Bad Id (must match /${TEMPLATE_ID_PATTERN.source}/)`)

  for (const bad of ['Bad Id', 'a:b', '', 'a'.repeat(65)]) {
    assert.throws(
      () => assertTemplateId(bad),
      (err: unknown) =>
        err instanceof HelmxError &&
        err.code === 'validation_error' &&
        err.status === 400 &&
        err.message === illegalTemplateIdMessage(bad) &&
        err.message.includes(TEMPLATE_ID_PATTERN.source) &&
        (err.details as { templateId?: string })?.templateId === bad,
    )
  }
})
