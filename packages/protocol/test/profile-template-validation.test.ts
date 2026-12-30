import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as browserEntry from '../src/browser.js'
import {
  MODEL_THINKING_LEVELS,
  TEMPLATE_ID_PATTERN,
  assertTemplateId,
  codePointLength,
  illegalTemplateIdMessage,
  validateProfileInput,
  validateProfileStarters,
  validatePromptTemplate,
} from '../src/index.js'
import { assertHelmxError } from './helpers/assert.js'

test('thinking levels, codePointLength, and assertTemplateId stay locked to canonical constants', () => {
  assert.ok(MODEL_THINKING_LEVELS.length > 0)
  const unknown = `${MODEL_THINKING_LEVELS.at(-1)}-plus`
  const expectedList = MODEL_THINKING_LEVELS.join(' | ')
  for (const level of MODEL_THINKING_LEVELS) {
    assert.doesNotThrow(() => validateProfileInput({ id: 'p', thinkingLevel: level }))
    assert.doesNotThrow(() => validateProfileStarters([{ label: 'l', prompt: 'p', thinkingLevel: level }]))
    assert.doesNotThrow(() => validatePromptTemplate({ id: 't', label: 'l', prompt: 'p', thinkingLevel: level }))
  }
  for (const run of [
    () => validateProfileInput({ id: 'p', thinkingLevel: unknown }),
    () => validateProfileStarters([{ label: 'l', prompt: 'p', thinkingLevel: unknown }]),
    () => validatePromptTemplate({ id: 't', label: 'l', prompt: 'p', thinkingLevel: unknown }),
  ]) {
    assert.throws(run, (err: unknown) => err instanceof Error && err.message.includes('thinkingLevel') && err.message.includes(expectedList))
  }

  assert.equal(browserEntry.codePointLength, codePointLength)
  assert.deepEqual([codePointLength(''), codePointLength('ab'), codePointLength('😀ab')], [0, 2, 3])

  for (const ok of ['code-review', 'a']) assert.doesNotThrow(() => assertTemplateId(ok))
  assert.equal(illegalTemplateIdMessage('Bad Id'), `illegal template id: Bad Id (must match /${TEMPLATE_ID_PATTERN.source}/)`)
  for (const bad of ['Bad Id', 'a:b', '', 'a'.repeat(65)]) {
    assertHelmxError(() => assertTemplateId(bad), 'validation_error', {
      status: 400, match: TEMPLATE_ID_PATTERN.source,
      check: (err) => {
        assert.equal(err.message, illegalTemplateIdMessage(bad))
        assert.equal((err.details as { templateId?: string })?.templateId, bad)
      },
    })
  }
})

test('autoSend: persists true for slotless prompts, normalizes false to omitted, and rejects slotted prompts', () => {
  assert.equal(validatePromptTemplate({ id: 'daily', label: 'Daily', prompt: 'Summarize today', autoSend: true }).autoSend, true)
  assert.equal('autoSend' in validatePromptTemplate({ id: 'daily', label: 'Daily', prompt: 'Summarize today', autoSend: false }), false)
  assert.equal(validateProfileStarters([{ label: 'Daily', prompt: 'Summarize today', autoSend: true }])[0]?.autoSend, true)
  const [falseStarter] = validateProfileStarters([{ label: 'Daily', prompt: 'Summarize today', autoSend: false }])
  assert.equal(falseStarter !== undefined && 'autoSend' in falseStarter, false)
  assert.doesNotThrow(() => validatePromptTemplate({ id: 'ci', label: 'CI', prompt: 'Check ${{ secrets.TOKEN }} and {{ .Values }}', autoSend: true }))

  assert.throws(() => validatePromptTemplate({ id: 'bad', label: 'Bad', prompt: 'hi', autoSend: 'yes' }), /autoSend must be a boolean/)
  assert.throws(() => validateProfileStarters([{ label: 'Bad', prompt: 'hi', autoSend: 1 }]), /autoSend must be a boolean/)

  for (const prompt of ['Inspect {{topic}}', 'Check {{range:7d|14d}}', 'Open {{dir@directory?}}']) {
    assert.throws(() => validatePromptTemplate({ id: 'slotted', label: 'Slotted', prompt, autoSend: true }), /autoSend cannot be enabled when prompt contains template slots/)
    assert.throws(() => validateProfileStarters([{ label: 'Slotted', prompt, autoSend: true }]), /autoSend cannot be enabled when prompt contains template slots/)
  }
})

test('Profile resources share pointer shapes and enforce unique IDs, names and absolute paths', () => {
  const workspace = { kind: 'workspace', name: 'Repo', id: 'repo', nodeId: 'remote-1', cwd: 'C:\\src' } as const
  const file = { kind: 'file', name: 'Résumé', id: 'spec', nodeId: 'local', path: '/docs/guide.md' } as const
  const ref = { kind: 'reference', name: 'Note', id: 'note', reference: { provider: 'custom:notes', kind: 'note', id: 'guide', label: 'Guide', target: 'note:guide' } } as const
  const resources: browserEntry.ProfileResource[] = [file, ref]
  const pointers: browserEntry.ResourcePointer[] = [workspace, ...resources]
  assert.deepEqual(browserEntry.normalizeResources(pointers), pointers)
  assertHelmxError(() => browserEntry.normalizeResources([{ ...workspace, cwd: 'D:\\repo\\..\\secret' }]), 'validation_error', { status: 400 })
  for (const fields of [{ nodeId: 'remote-1' }, { cwd: '/repo' }]) {
    assert.throws(() => validateProfileInput({ id: 'review', ...fields }), /unknown field/)
  }
  const profile: browserEntry.Profile = validateProfileInput({ id: 'review', resources })
  assert.deepEqual(profile, { id: 'review', resources })
  assert.deepEqual(browserEntry.validateProfileInput({ id: 'review', resources: [] }), { id: 'review', resources: [] })
  assert.equal(validateProfileInput({ id: 'review', resources: [{ ...file, name: ' Guide ' }] }).resources?.[0]?.name, 'Guide')
  assert.doesNotThrow(() => validateProfileInput({ id: 'review', resources: [{ ...file, name: '𠮷'.repeat(120) }] }))
  for (const invalid of [
    null, {}, [null], [workspace], pointers, [{ ...file, id: 'bad id' }], [{ ...file, nodeId: 'invalid/node' }],
    [{ ...file, name: '  ' }], [{ ...file, nodeId: undefined }], [{ ...file, path: 'relative' }],
    [{ ...file, path: '/docs/../secret' }], [{ ...file, path: '/bad\npath' }],
    [file, { ...ref, id: file.id }], [file, { ...ref, name: ' RE\u0301SUMÉ ' }], [{ ...file, cwd: '/extra' }],
    [{ ...ref, reference: { ...ref.reference, label: ' padded ' } }], [{ ...ref, reference: { ...ref.reference, hint: 'bad\nline' } }],
    [{ ...workspace, kind: 'noteScope', vault: 'personal', folder: '', vaultPath: '/docs' }],
    Array.from({ length: 65 }, (_, i) => ({ ...file, id: `f${i}`, name: `file${i}` })),
  ]) assertHelmxError(() => validateProfileInput({ id: 'review', resources: invalid }), 'validation_error', { status: 400 })
})
