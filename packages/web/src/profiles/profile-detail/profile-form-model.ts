/**
 * 角色详情抽屉表单的纯数据模型（无组件导出）：表单初值、异步详情合并、脏检查、校验与提交。
 * fetch / dirty / busy / confirm 生命周期归 `ui/use-resource-editor.ts`，这里只保留角色域规则。
 */
import type { NodeInfo } from '@helmx/protocol/browser'
import type { SelectOption } from '@helmx/ui'
import type { Profile, StarterDraft } from '../profile-center-model.js'
import {
  buildProfileSavePayload,
  profilesApi,
  profileIdValid,
  resolveProfileModel,
  startersToDrafts,
  validateStarterDrafts,
} from '../profile-center-model.js'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import { buildNodeSelectOptions } from '../../modals/nodes-modal-model.js'

export interface StarterFormItem extends StarterDraft {
  /** Stable client-side React key for mutable starter rows. */
  key: string
}

export interface ProfileFormState {
  id: string
  name: string
  model: string
  thinkingLevel: string
  /** 绑定的默认计算节点 ID；空串 = 继承调用方节点（缺省回退本机 local，保存时省略 nodeId）。 */
  nodeId: string
  cwd: string
  /** Profile.restrictToCwd 护栏：文件工具与子代理 cwd 限定在会话工作目录内。 */
  restrictToCwd: boolean
  system: string
  systemEdited: boolean
  useAllSkills: boolean
  selectedSkillIds: string[]
  starters: StarterFormItem[]
  /** 保存时非表单字段（tags/managedByPlugin）从最近详情快照透传。 */
  source: Profile | null
}

let nextStarterKey = 1

function nextStarterFormItem(draft: StarterDraft): StarterFormItem {
  return { ...draft, key: `starter-${nextStarterKey++}` }
}
export function toStarterFormItems(starters: Profile['starters']): StarterFormItem[] {
  return startersToDrafts(starters).map(nextStarterFormItem)
}

/** A blank starter row to append to the draft. */
export function newStarterItem(): StarterFormItem {
  return nextStarterFormItem({ label: '', prompt: '' })
}

/** 表单初值：新建为空白草稿；编辑取自列表摘要或异步拉到的完整详情。 */
export function createInitialForm(profile: Profile | null, isNew: boolean): ProfileFormState {
  if (isNew || !profile) {
    return {
      id: '',
      name: '',
      model: '',
      thinkingLevel: '',
      nodeId: '',
      cwd: '',
      restrictToCwd: false,
      system: '',
      systemEdited: false,
      useAllSkills: true,
      selectedSkillIds: [],
      starters: [],
      source: null,
    }
  }

  return {
    id: profile.id,
    name: profile.name ?? '',
    model: resolveProfileModel(profile) ?? '',
    thinkingLevel: profile.thinkingLevel ?? '',
    nodeId: profile.nodeId ?? '',
    cwd: profile.cwd ?? '',
    restrictToCwd: profile.restrictToCwd === true,
    system: profile.system ?? '',
    systemEdited: false,
    useAllSkills: profile.skills === undefined,
    selectedSkillIds: Array.isArray(profile.skills) ? [...profile.skills] : [],
    starters: toStarterFormItems(profile.starters),
    source: profile,
  }
}

function sortedSkillsKey(ids: string[]): string {
  return [...ids].sort().join(',')
}

function sameStartersDraft(a: StarterDraft[], b: StarterDraft[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (item, idx) =>
        item.label === b[idx]?.label &&
        item.prompt === b[idx]?.prompt &&
        (item.pinToEmpty !== false) === (b[idx]?.pinToEmpty !== false) &&
        (item.autoSend === true) === (b[idx]?.autoSend === true) &&
        (item.model ?? '') === (b[idx]?.model ?? '') &&
        (item.thinkingLevel ?? '') === (b[idx]?.thinkingLevel ?? '') &&
        (item.modelScope ?? 'nextTurn') === (b[idx]?.modelScope ?? 'nextTurn'),
    )
  )
}

/** 异步详情到达时仅回填用户未改动的字段（与初值逐项比较），保留进行中的编辑。 */
export function mergeHydratedDetailPreservingEdits(
  prev: ProfileFormState,
  initial: ProfileFormState,
  hydrated: ProfileFormState,
): ProfileFormState {
  const prevSkills = sortedSkillsKey(prev.selectedSkillIds)
  const initSkills = sortedSkillsKey(initial.selectedSkillIds)
  return {
    ...prev,
    name: prev.name === initial.name ? hydrated.name : prev.name,
    model: prev.model === initial.model ? hydrated.model : prev.model,
    thinkingLevel: prev.thinkingLevel === initial.thinkingLevel ? hydrated.thinkingLevel : prev.thinkingLevel,
    nodeId: prev.nodeId === initial.nodeId ? hydrated.nodeId : prev.nodeId,
    cwd: prev.cwd === initial.cwd ? hydrated.cwd : prev.cwd,
    restrictToCwd: prev.restrictToCwd === initial.restrictToCwd ? hydrated.restrictToCwd : prev.restrictToCwd,
    system: !prev.systemEdited && prev.system === initial.system ? hydrated.system : prev.system,
    useAllSkills: prev.useAllSkills === initial.useAllSkills ? hydrated.useAllSkills : prev.useAllSkills,
    selectedSkillIds: prevSkills === initSkills ? hydrated.selectedSkillIds : prev.selectedSkillIds,
    starters: sameStartersDraft(prev.starters, initial.starters) ? hydrated.starters : prev.starters,
    source: hydrated.source,
  }
}

/** 脏表单判定：新建模式任一字段非空即脏；编辑模式与最近基线逐项比较。 */
export function isProfileFormDirty(form: ProfileFormState, baseline: ProfileFormState, isNew: boolean): boolean {
  if (isNew) {
    return (
      form.id.trim() !== '' ||
      form.name.trim() !== '' ||
      form.model.trim() !== '' ||
      form.thinkingLevel !== '' ||
      form.nodeId.trim() !== '' ||
      form.cwd.trim() !== '' ||
      form.restrictToCwd ||
      form.system.trim() !== '' ||
      !form.useAllSkills ||
      form.selectedSkillIds.length > 0 ||
      form.starters.length > 0
    )
  }

  if (form.id !== baseline.id) return true
  if (form.name !== baseline.name) return true
  if (form.model !== baseline.model) return true
  if (form.thinkingLevel !== baseline.thinkingLevel) return true
  if (form.nodeId !== baseline.nodeId) return true
  if (form.cwd !== baseline.cwd) return true
  if (form.restrictToCwd !== baseline.restrictToCwd) return true
  if (form.systemEdited || form.system !== baseline.system) return true
  if (form.useAllSkills !== baseline.useAllSkills) return true
  if (!sameStartersDraft(form.starters, baseline.starters)) return true

  return sortedSkillsKey(form.selectedSkillIds) !== sortedSkillsKey(baseline.selectedSkillIds)
}

/** 提交前的首个阻断问题：ID 规则（新建校验格式）与引导词草稿。 */
export function validateProfileForm(
  form: ProfileFormState,
  isNew: boolean,
  t: WebMessageTranslator,
): string | null {
  const id = form.id.trim()
  if (id === '') return t('profiles.drawer.error.idRequired')
  if (isNew && !profileIdValid(id)) return t('profiles.drawer.error.idInvalid')
  const starterError = validateStarterDrafts(form.starters, t)
  return starterError === null
    ? null
    : t('profiles.drawer.error.starterPrefix', { index: starterError.index + 1, error: starterError.error })
}

/** 新建走 POST、编辑走 PUT；`system` 仅在显式编辑过时随 PUT 提交（避免覆盖并发的 SYSTEM.md 写入）。 */
export function saveProfileForm(form: ProfileFormState, isNew: boolean): Promise<Profile> {
  const payload = buildProfileSavePayload({
    id: form.id.trim(),
    name: form.name,
    model: form.model,
    thinkingLevel: form.thinkingLevel,
    nodeId: form.nodeId,
    cwd: form.cwd,
    restrictToCwd: form.restrictToCwd,
    system: form.system,
    skills: form.useAllSkills ? undefined : form.selectedSkillIds,
    starters: form.starters,
    source: form.source,
    isNew,
    includeSystem: form.systemEdited,
  })
  return isNew ? profilesApi.create(payload) : profilesApi.update(form.id.trim(), payload)
}

/** 保存成功后的落点：`source` 换成服务端快照；保存期间未再改动系统提示词则清掉 `systemEdited`。 */
export function settleProfileForm(
  submitted: ProfileFormState,
  saved: Profile,
  current: ProfileFormState,
): ProfileFormState {
  return {
    ...current,
    source: saved,
    systemEdited: current.system === submitted.system ? false : current.systemEdited,
  }
}

/**
 * Build default-node select options with honest inherit-vs-pin semantics:
 * 1. `''` ("Inherit caller node (defaults to local)") is always first;
 * 2. `'local'` (explicit local pin) is always available even before live node data arrives;
 * 3. Remote nodes follow deduplicated; unknown pinned IDs stay preserved via fallback entry.
 */
export function buildProfileNodeSelectOptions(input: {
  nodes: ReadonlyArray<NodeInfo>
  selectedNodeId: string
  t: WebMessageTranslator
}): SelectOption<string>[] {
  const hasLocal = input.nodes.some((node) => node.id === 'local' || node.kind === 'local')
  const nodesWithLocal: ReadonlyArray<NodeInfo> = hasLocal
    ? input.nodes
    : [{ id: 'local', kind: 'local', online: true } as NodeInfo, ...input.nodes]
  return buildNodeSelectOptions({
    nodes: nodesWithLocal,
    selectedNodeId: input.selectedNodeId,
    t: input.t,
    unboundLabel: input.t('profiles.drawer.unboundNode'),
    unknownNodeLabel: (id) => input.t('profiles.drawer.unknownNode', { id }),
  })
}
