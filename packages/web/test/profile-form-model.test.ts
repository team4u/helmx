/**
 * 角色详情抽屉表单纯模型契约测试（拆分自 ProfileDetailDrawer）：
 * - isProfileFormDirty：新建模式任一字段非空即脏；编辑模式逐项对比基线（技能顺序无关、starters 按 label/prompt）；
 * - mergeHydratedDetailPreservingEdits：异步详情只回填用户未触碰的字段，保留进行中的编辑。
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { NodeInfo, Profile } from '@helmx/protocol'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { buildProfileSavePayload } from '../src/profiles/profile-center-model.js'
import {
  buildProfileNodeSelectOptions,
  createInitialForm,
  isProfileFormDirty,
  mergeHydratedDetailPreservingEdits,
  toStarterFormItems,
  type ProfileFormState,
} from '../src/profiles/profile-detail/profile-form-model.js'

function makeProfile(partial: Partial<Profile> = {}): Profile {
  return {
    id: 'coder',
    name: 'Coder',
    defaultModel: 'openai/gpt',
    nodeId: 'local',
    cwd: '/w',
    system: 'be terse',
    skills: ['git-commit', 'memory'],
    starters: [{ label: 'Run', prompt: 'run it' }],
    ...partial,
  } as Profile
}

test('isProfileFormDirty：新建模式空表单不脏，任一字段非空 / 开关开启即脏', () => {
  const empty = createInitialForm(null, true)
  assert.equal(isProfileFormDirty(empty, empty, true), false)
  assert.equal(isProfileFormDirty({ ...empty, id: '  ' }, empty, true), false)
  assert.equal(isProfileFormDirty({ ...empty, id: 'a' }, empty, true), true)
  assert.equal(isProfileFormDirty({ ...empty, restrictToCwd: true }, empty, true), true)
  assert.equal(isProfileFormDirty({ ...empty, useAllSkills: false }, empty, true), true)
  assert.equal(isProfileFormDirty({ ...empty, starters: toStarterFormItems(makeProfile().starters) }, empty, true), true)
})

test('isProfileFormDirty：编辑模式逐项对比基线，技能白名单比较与顺序无关，starters 比较 label / prompt', () => {
  const profile = makeProfile()
  const baseline = createInitialForm(profile, false)
  assert.equal(isProfileFormDirty(baseline, baseline, false), false)

  const reorderedSkills: ProfileFormState = { ...baseline, selectedSkillIds: [...baseline.selectedSkillIds].reverse() }
  assert.equal(isProfileFormDirty(reorderedSkills, baseline, false), false)
  assert.equal(isProfileFormDirty({ ...baseline, selectedSkillIds: ['git-commit'] }, baseline, false), true)
  assert.equal(isProfileFormDirty({ ...baseline, systemEdited: true }, baseline, false), true)
  assert.equal(isProfileFormDirty({ ...baseline, name: 'Other' }, baseline, false), true)

  // starters 的 key 为客户端临时序号，重排 / 重建不影响脏判定，仅 label / prompt 变化才算脏
  const rebuiltStarters: ProfileFormState = {
    ...baseline,
    starters: toStarterFormItems(profile.starters),
  }
  assert.equal(isProfileFormDirty(rebuiltStarters, baseline, false), false)
  assert.equal(
    isProfileFormDirty(
      { ...baseline, starters: [{ key: 'x', label: 'Run', prompt: 'changed' }] },
      baseline,
      false,
    ),
    true,
  )
})

test('mergeHydratedDetailPreservingEdits：仅回填未编辑字段并刷新 source', () => {
  const profile = makeProfile()
  const initial = createInitialForm(profile, false)
  const detail = makeProfile({ name: 'Coder v2', system: 'be verbose', skills: ['git-commit', 'memory', 'plan'] })
  const hydrated = createInitialForm(detail, false)
  assert.equal(hydrated.name, 'Coder v2')
  assert.equal(hydrated.system, 'be verbose')
  assert.equal(hydrated.source, detail)

  // 用户已改名（与初值不同）：保留用户输入；未动的 system 回填详情；已编辑的 system 保留编辑
  const editedName: ProfileFormState = { ...initial, name: 'Mine' }
  const merged = mergeHydratedDetailPreservingEdits(editedName, initial, hydrated)
  assert.equal(merged.name, 'Mine')
  assert.equal(merged.system, 'be verbose')
  assert.equal(merged.source, detail)

  const editedSystem: ProfileFormState = { ...initial, system: 'custom', systemEdited: true }
  assert.equal(mergeHydratedDetailPreservingEdits(editedSystem, initial, hydrated).system, 'custom')
})

test('nodeId 继承与显式固定三态往返：undefined / local / 远端节点精确保持与重置', () => {
  // 1. Inherit (nodeId: undefined) round-trip
  const inheritProfile = makeProfile({ nodeId: undefined })
  const inheritForm = createInitialForm(inheritProfile, false)
  assert.equal(inheritForm.nodeId, '')
  const inheritPayload = buildProfileSavePayload({
    id: inheritForm.id,
    name: inheritForm.name,
    nodeId: inheritForm.nodeId,
    source: inheritProfile,
    isNew: false,
  })
  assert.equal('nodeId' in inheritPayload, false, 'inherit state omits nodeId from payload')
  assert.equal(createInitialForm(inheritPayload, false).nodeId, '')

  // 2. Pin to local (nodeId: 'local') round-trip & reset back to inherit
  const localPinned = makeProfile({ nodeId: 'local' })
  const localForm = createInitialForm(localPinned, false)
  assert.equal(localForm.nodeId, 'local')
  const localPayload = buildProfileSavePayload({
    id: localForm.id,
    name: localForm.name,
    nodeId: localForm.nodeId,
    source: localPinned,
    isNew: false,
  })
  assert.equal(localPayload.nodeId, 'local', 'explicit local pin preserves nodeId="local"')

  const resetToInherit: ProfileFormState = { ...localForm, nodeId: '' }
  assert.equal(isProfileFormDirty(resetToInherit, localForm, false), true)
  const resetPayload = buildProfileSavePayload({
    id: resetToInherit.id,
    name: resetToInherit.name,
    nodeId: resetToInherit.nodeId,
    source: localPinned,
    isNew: false,
  })
  assert.equal('nodeId' in resetPayload, false, 'resetting to inherit removes nodeId from PUT payload')

  // 3. Pin to remote node & switch from inherit -> local
  const remotePinned = makeProfile({ nodeId: 'gpu-1' })
  const remoteForm = createInitialForm(remotePinned, false)
  assert.equal(remoteForm.nodeId, 'gpu-1')
  const remotePayload = buildProfileSavePayload({
    id: remoteForm.id,
    name: remoteForm.name,
    nodeId: remoteForm.nodeId,
    source: remotePinned,
    isNew: false,
  })
  assert.equal(remotePayload.nodeId, 'gpu-1')
  assert.equal(isProfileFormDirty({ ...inheritForm, nodeId: 'local' }, inheritForm, false), true)
})

test('buildProfileNodeSelectOptions：继承项置顶、local 始终可选、远端与未知节点完整保留', () => {
  const enT = createWebTranslator('en')
  const zhT = createWebTranslator('zh-CN')

  // Even when nodes list is empty (cold start), inherit ('') is first and 'local' is explicitly selectable
  const cold = buildProfileNodeSelectOptions({ nodes: [], selectedNodeId: '', t: enT })
  assert.deepEqual(
    cold.map((o) => o.value),
    ['', 'local'],
  )
  assert.equal(cold[0]!.label, 'Inherit caller node (defaults to local)')

  // With remote + local nodes and an unknown pinned node
  const nodes: NodeInfo[] = [
    { id: 'local', kind: 'local', online: true },
    { id: 'gpu-1', kind: 'byom', online: true },
  ]
  const populated = buildProfileNodeSelectOptions({ nodes, selectedNodeId: 'ghost-node', t: zhT })
  assert.deepEqual(
    populated.map((o) => o.value),
    ['', 'local', 'gpu-1', 'ghost-node'],
  )
  assert.equal(populated[0]!.label, '继承调用方节点（默认本机）')
})
