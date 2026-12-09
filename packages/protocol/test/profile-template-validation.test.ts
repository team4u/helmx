/**
 * Profile / template contract validators stay locked to the shared `MODEL_THINKING_LEVELS` and
 * `TEMPLATE_ID_PATTERN` single sources: a level added to (or removed from) the conversation contract
 * must be accepted (or rejected) by profiles, profile starters and templates alike, and the illegal
 * template id diagnostic must be derived from the pattern rather than a hand-copied regex.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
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

test('thinking levels: profiles, starters and templates accept exactly MODEL_THINKING_LEVELS', () => {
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

test('codePointLength: one canonical helper on both protocol entries', () => {
  assert.ok(browserEntry.codePointLength === codePointLength)
  assert.equal(codePointLength(''), 0)
  assert.equal(codePointLength('ab'), 2)
  assert.equal(codePointLength('😀ab'), 3)
})

test('assertTemplateId: 400 validation_error with a diagnostic derived from TEMPLATE_ID_PATTERN', () => {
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

test('autoSend: persists true for slotless prompts, normalizes false to omitted, and rejects prompts with template slots', () => {
  // Slotless prompts persist autoSend: true and normalize autoSend: false -> omitted
  const savedTpl = validatePromptTemplate({ id: 'daily', label: 'Daily', prompt: 'Summarize today', autoSend: true })
  assert.equal(savedTpl.autoSend, true)
  const falseTpl = validatePromptTemplate({ id: 'daily', label: 'Daily', prompt: 'Summarize today', autoSend: false })
  assert.equal('autoSend' in falseTpl, false)

  const [savedStarter] = validateProfileStarters([{ label: 'Daily', prompt: 'Summarize today', autoSend: true }])
  assert.equal(savedStarter?.autoSend, true)
  const [falseStarter] = validateProfileStarters([{ label: 'Daily', prompt: 'Summarize today', autoSend: false }])
  assert.equal(falseStarter !== undefined && 'autoSend' in falseStarter, false)

  // Anti-false-positive braces (GitHub Actions / Go templates) are not template slots -> autoSend allowed
  assert.doesNotThrow(() =>
    validatePromptTemplate({ id: 'ci', label: 'CI', prompt: 'Check ${{ secrets.TOKEN }} and {{ .Values }}', autoSend: true }),
  )

  // Non-boolean autoSend rejected
  assert.throws(() => validatePromptTemplate({ id: 'bad', label: 'Bad', prompt: 'hi', autoSend: 'yes' }), /autoSend must be a boolean/)
  assert.throws(() => validateProfileStarters([{ label: 'Bad', prompt: 'hi', autoSend: 1 }]), /autoSend must be a boolean/)

  // Prompts containing any valid interactive slot reject autoSend: true
  for (const slottedPrompt of ['Inspect {{topic}}', 'Check {{range:7d|14d}}', 'Open {{dir@directory?}}']) {
    assert.throws(
      () => validatePromptTemplate({ id: 'slotted', label: 'Slotted', prompt: slottedPrompt, autoSend: true }),
      /autoSend cannot be enabled when prompt contains template slots/,
    )
    assert.throws(
      () => validateProfileStarters([{ label: 'Slotted', prompt: slottedPrompt, autoSend: true }]),
      /autoSend cannot be enabled when prompt contains template slots/,
    )
  }
})
