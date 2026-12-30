import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { Profile } from '@helmx/protocol'
import { buildProfileSavePayload } from '../src/profiles/profile-center-model.js'
import {
  createInitialForm, isProfileFormDirty,
  mergeHydratedDetailPreservingEdits, toStarterFormItems, type ProfileFormState,
} from '../src/profiles/profile-detail/profile-form-model.js'

const makeProfile = (partial: Partial<Profile> = {}): Profile => ({
  id: 'coder', name: 'Coder', defaultModel: 'openai/gpt',
  system: 'be terse', skills: ['git-commit', 'memory'], starters: [{ label: 'Run', prompt: 'run it' }],
  ...partial,
} as Profile)

test('isProfileFormDirty & mergeHydratedDetailPreservingEdits: new/edit dirty detection and selective detail hydration', () => {
  const empty = createInitialForm(null, true)
  for (const [patch, dirty] of [
    [{}, false], [{ id: '  ' }, false], [{ id: 'a' }, true],
    [{ restrictToCwd: true }, true], [{ useAllSkills: false }, true],
    [{ starters: toStarterFormItems(makeProfile().starters) }, true],
  ] as Array<[Partial<ProfileFormState>, boolean]>) {
    assert.equal(isProfileFormDirty({ ...empty, ...patch }, empty, true), dirty)
  }

  const profile = makeProfile()
  const base = createInitialForm(profile, false)
  for (const [patch, dirty] of [
    [{}, false],
    [{ selectedSkillIds: [...base.selectedSkillIds].reverse() }, false],
    [{ selectedSkillIds: ['git-commit'] }, true],
    [{ systemEdited: true }, true],
    [{ name: 'Other' }, true],
    [{ starters: toStarterFormItems(profile.starters) }, false],
    [{ starters: [{ key: 'x', label: 'Run', prompt: 'changed' }] }, true],
  ] as Array<[Partial<ProfileFormState>, boolean]>) {
    assert.equal(isProfileFormDirty({ ...base, ...patch }, base, false), dirty)
  }

  const detail = makeProfile({ name: 'Coder v2', system: 'be verbose', skills: ['git-commit', 'memory', 'plan'] })
  const hydrated = createInitialForm(detail, false)
  assert.deepEqual([hydrated.name, hydrated.system, hydrated.source], ['Coder v2', 'be verbose', detail])

  const merged = mergeHydratedDetailPreservingEdits({ ...base, name: 'Mine' }, base, hydrated)
  assert.deepEqual([merged.name, merged.system, merged.source], ['Mine', 'be verbose', detail])
  assert.equal(mergeHydratedDetailPreservingEdits({ ...base, system: 'custom', systemEdited: true }, base, hydrated).system, 'custom')
})

test('profile resources hydrate, preserve edits and clear explicitly while retaining guardrails', () => {
  const resources: NonNullable<Profile['resources']> = [
    { kind: 'file', id: 'plan', name: 'Plan', nodeId: 'local', path: '/work/plan.md' },
    { kind: 'reference', id: 'doc', name: 'Doc', reference: { provider: 'builtin:notes', kind: 'note', id: 'doc.md', label: 'Document', hint: 'doc.md' } },
  ]
  const empty = createInitialForm(null, true)
  const base = createInitialForm(makeProfile(), false)
  const detail = createInitialForm(makeProfile({ resources, restrictToCwd: true }), false)
  const hydrated = mergeHydratedDetailPreservingEdits({ ...base, name: 'Edited' }, base, detail)
  assert.deepEqual(hydrated.resources, resources)
  assert.ok(isProfileFormDirty({ ...empty, resources }, empty, true))
  assert.ok(!isProfileFormDirty({ ...detail, resources: structuredClone(resources) }, detail, false))
  const cleared = { ...detail, resources: [] }
  assert.ok(isProfileFormDirty(cleared, detail, false))
  assert.deepEqual(mergeHydratedDetailPreservingEdits(cleared, detail, detail).resources, [])
  const saved = buildProfileSavePayload({ ...detail, isNew: true })
  assert.deepEqual([saved.resources, saved.restrictToCwd], [resources, true])
  assert.deepEqual(buildProfileSavePayload({ ...cleared, isNew: false }).resources, [])
})
