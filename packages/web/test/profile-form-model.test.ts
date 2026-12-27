import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { NodeInfo, Profile } from '@helmx/protocol'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { buildProfileSavePayload } from '../src/profiles/profile-center-model.js'
import {
  buildProfileNodeSelectOptions, createInitialForm, isProfileFormDirty,
  mergeHydratedDetailPreservingEdits, toStarterFormItems, type ProfileFormState,
} from '../src/profiles/profile-detail/profile-form-model.js'

const makeProfile = (partial: Partial<Profile> = {}): Profile => ({
  id: 'coder', name: 'Coder', defaultModel: 'openai/gpt', nodeId: 'local', cwd: '/w',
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

test('nodeId tri-state round-trip (undefined / local / remote) and buildProfileNodeSelectOptions', () => {
  const inheritProfile = makeProfile({ nodeId: undefined })
  const inheritForm = createInitialForm(inheritProfile, false)
  assert.equal(inheritForm.nodeId, '')
  const inheritPayload = buildProfileSavePayload({ id: inheritForm.id, name: inheritForm.name, nodeId: inheritForm.nodeId, source: inheritProfile, isNew: false })
  assert.equal('nodeId' in inheritPayload, false)
  assert.equal(createInitialForm(inheritPayload, false).nodeId, '')

  const localPinned = makeProfile({ nodeId: 'local' })
  const localForm = createInitialForm(localPinned, false)
  assert.equal(localForm.nodeId, 'local')
  assert.equal(buildProfileSavePayload({ id: localForm.id, name: localForm.name, nodeId: localForm.nodeId, source: localPinned, isNew: false }).nodeId, 'local')

  const resetToInherit: ProfileFormState = { ...localForm, nodeId: '' }
  assert.equal(isProfileFormDirty(resetToInherit, localForm, false), true)
  assert.equal('nodeId' in buildProfileSavePayload({ id: resetToInherit.id, name: resetToInherit.name, nodeId: resetToInherit.nodeId, source: localPinned, isNew: false }), false)

  const remotePinned = makeProfile({ nodeId: 'gpu-1' })
  const remoteForm = createInitialForm(remotePinned, false)
  assert.equal(remoteForm.nodeId, 'gpu-1')
  assert.equal(buildProfileSavePayload({ id: remoteForm.id, name: remoteForm.name, nodeId: remoteForm.nodeId, source: remotePinned, isNew: false }).nodeId, 'gpu-1')
  assert.equal(isProfileFormDirty({ ...inheritForm, nodeId: 'local' }, inheritForm, false), true)

  const cold = buildProfileNodeSelectOptions({ nodes: [], selectedNodeId: '', t: createWebTranslator('en') })
  assert.deepEqual(cold.map((o) => o.value), ['', 'local'])
  assert.equal(cold[0]!.label, 'Inherit caller node (defaults to local)')

  const nodes: NodeInfo[] = [{ id: 'local', kind: 'local', online: true }, { id: 'gpu-1', kind: 'byom', online: true }]
  const populated = buildProfileNodeSelectOptions({ nodes, selectedNodeId: 'ghost-node', t: createWebTranslator('zh-CN') })
  assert.deepEqual(populated.map((o) => o.value), ['', 'local', 'gpu-1', 'ghost-node'])
  assert.equal(populated[0]!.label, '继承调用方节点（默认本机）')
})

test('profile resources hydrate, preserve edits and clear explicitly without changing the default environment', () => {
  const resources: NonNullable<Profile['resources']> = [
    { kind: 'workspace', id: 'src', name: 'Source', nodeId: 'build', cwd: '/build/src' },
    { kind: 'file', id: 'plan', name: 'Plan', nodeId: 'local', path: '/work/plan.md' },
    { kind: 'reference', id: 'doc', name: 'Doc', reference: { provider: 'builtin:notes', id: 'doc.md', label: 'Document', hint: 'doc.md' } },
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
  assert.deepEqual([saved.resources, saved.nodeId, saved.cwd, saved.restrictToCwd], [resources, 'local', '/w', true])
  assert.deepEqual(buildProfileSavePayload({ ...cleared, isNew: false }).resources, [])
})
