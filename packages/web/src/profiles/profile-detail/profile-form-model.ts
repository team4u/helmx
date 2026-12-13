import { isAbsoluteTargetPath, MODEL_TIER_PREFIX, parseModelTierRef, type ConversationSummary, type HostModelsSlice, type NodeInfo } from '@helmx/protocol/browser'
import type { SelectOption } from '@helmx/ui'
import type { OverrideChainLayer } from '../../centers/CenterPrimitives.js'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import type { ModelCatalogDefaults } from '../../lib/api.js'
import { buildNodeSelectOptions } from '../../modals/nodes-modal-model.js'
import { isNodeOnline } from '../../nodes/node-center-model.js'
import { matchesNormalizedQuery } from '../../ui/resource-center-model.js'
import { mergeUneditedFields } from '../../ui/use-resource-editor.js'
import {
  buildProfileSavePayload,
  profilesApi,
  profileIdValid,
  resolveEffectiveProfileModel,
  resolveProfileModel,
  startersToDrafts,
  validateStarterDrafts,
  type Profile,
  type StarterDraft,
} from '../profile-center-model.js'

export interface StarterFormItem extends StarterDraft { key: string }

export interface ProfileFormState {
  id: string
  name: string
  model: string
  thinkingLevel: string
  nodeId: string
  cwd: string
  restrictToCwd: boolean
  system: string
  systemEdited: boolean
  useAllSkills: boolean
  selectedSkillIds: string[]
  starters: StarterFormItem[]
  source: Profile | null
}

let nextStarterKey = 1
const nextStarterFormItem = (draft: StarterDraft): StarterFormItem => ({ ...draft, key: `starter-${nextStarterKey++}` })
export const toStarterFormItems = (starters: Profile['starters']): StarterFormItem[] =>
  startersToDrafts(starters).map(nextStarterFormItem)
export const newStarterItem = (): StarterFormItem => nextStarterFormItem({ label: '', prompt: '' })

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

const sortedSkillsKey = (ids: string[]): string => [...ids].sort().join(',')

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

const SCALAR_KEYS = ['id', 'name', 'model', 'thinkingLevel', 'nodeId', 'cwd', 'restrictToCwd', 'useAllSkills'] as const

/**
 * List summaries may omit full SYSTEM.md; when async detail arrives, only backfill fields the user
 * has not modified (compared against initial snapshot) so in-progress edits are never clobbered.
 */
export function mergeHydratedDetailPreservingEdits(
  prev: ProfileFormState,
  initial: ProfileFormState,
  hydrated: ProfileFormState,
): ProfileFormState {
  const merged = mergeUneditedFields(prev, initial, hydrated)
  return {
    ...merged,
    system: !prev.systemEdited && prev.system === initial.system ? hydrated.system : prev.system,
    systemEdited: prev.systemEdited,
    selectedSkillIds:
      sortedSkillsKey(prev.selectedSkillIds) === sortedSkillsKey(initial.selectedSkillIds)
        ? hydrated.selectedSkillIds
        : prev.selectedSkillIds,
    starters: sameStartersDraft(prev.starters, initial.starters) ? hydrated.starters : prev.starters,
    source: hydrated.source,
  }
}

export function isProfileFormDirty(form: ProfileFormState, baseline: ProfileFormState, isNew: boolean): boolean {
  if (isNew) {
    return (
      form.id.trim() !== '' || form.name.trim() !== '' || form.model.trim() !== '' ||
      form.thinkingLevel !== '' || form.nodeId.trim() !== '' || form.cwd.trim() !== '' ||
      form.restrictToCwd || form.system.trim() !== '' || !form.useAllSkills ||
      form.selectedSkillIds.length > 0 || form.starters.length > 0
    )
  }
  return (
    SCALAR_KEYS.some((k) => form[k] !== baseline[k]) ||
    form.systemEdited ||
    form.system !== baseline.system ||
    !sameStartersDraft(form.starters, baseline.starters) ||
    sortedSkillsKey(form.selectedSkillIds) !== sortedSkillsKey(baseline.selectedSkillIds)
  )
}

export function validateProfileForm(form: ProfileFormState, isNew: boolean, t: WebMessageTranslator): string | null {
  const id = form.id.trim()
  if (id === '') return t('profiles.drawer.error.idRequired')
  if (isNew && !profileIdValid(id)) return t('profiles.drawer.error.idInvalid')
  const starterError = validateStarterDrafts(form.starters, t)
  return starterError === null
    ? null
    : t('profiles.drawer.error.starterPrefix', { index: starterError.index + 1, error: starterError.error })
}

/** POST for new profiles, PUT for edits; `system` is only sent on PUT when explicitly edited so concurrent SYSTEM.md writes are never overwritten. */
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
 * `''` (inherit caller node) first, explicit `'local'` always available, plus remote/unknown nodes.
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

export interface ProfileFieldValidation {
  idError?: string
  cwdWarning?: string
  nodeWarning?: string
}

export function validateProfileFieldHints(input: {
  form: ProfileFormState
  isNew: boolean
  existingProfileIds: ReadonlyArray<string>
  nodes: ReadonlyArray<NodeInfo>
  t: WebMessageTranslator
}): ProfileFieldValidation {
  const out: ProfileFieldValidation = {}
  const id = input.form.id.trim()
  if (input.isNew && id !== '') {
    if (!profileIdValid(id)) {
      out.idError = input.t('profiles.drawer.error.idInvalid')
    } else if (input.existingProfileIds.some((existing) => existing === id)) {
      out.idError = input.t('profiles.drawer.error.idDuplicate', { id })
    }
  }
  const cwd = input.form.cwd.trim()
  if (cwd !== '' && !isAbsoluteTargetPath(cwd)) {
    out.cwdWarning = input.t('profiles.drawer.warn.cwdRelative')
  }
  const nodeId = input.form.nodeId.trim()
  if (nodeId !== '' && nodeId !== 'local') {
    const found = input.nodes.find((n) => n.id === nodeId)
    if (found === undefined) {
      out.nodeWarning = input.t('profiles.drawer.warn.nodeUnknown', { id: nodeId })
    } else if (!isNodeOnline(found)) {
      out.nodeWarning = input.t('profiles.drawer.warn.nodeOffline', { id: nodeId })
    }
  }
  return out
}

export type ProfileDrawerSectionId = 'identity' | 'guardrail' | 'activity' | 'system' | 'starters' | 'skills'

export function matchProfileDrawerSections(
  query: string,
  t: WebMessageTranslator,
): Record<ProfileDrawerSectionId, boolean> {
  const needle = query.trim()
  if (needle === '') {
    return { identity: true, guardrail: true, activity: true, system: true, starters: true, skills: true }
  }
  const match = (fields: ReadonlyArray<string>) => matchesNormalizedQuery(needle, fields)
  return {
    identity: match([
      t('profiles.drawer.field.id'),
      t('profiles.drawer.field.name'),
      t('profiles.drawer.field.defaultModel'),
      t('profiles.drawer.field.defaultNode'),
      t('profiles.drawer.field.cwd'),
      'id',
      'name',
      'model',
      'node',
      'cwd',
      '模型',
      '节点',
      '目录',
    ]),
    guardrail: match([
      t('profiles.drawer.field.restrictToCwd'),
      t('profiles.drawer.advancedTitle'),
      'restrict',
      'cwd',
      'guardrail',
      '高级',
      '限定',
      '工作目录',
    ]),
    activity: match([t('profiles.drawer.activity.title'), 'activity', 'conversation', '运行', '会话']),
    system: match([t('profiles.drawer.system.title'), 'system', 'prompt', 'SYSTEM.md', '提示词', '指令']),
    starters: match([t('profiles.drawer.starters.title'), 'starter', 'template', '引导词', '模板']),
    skills: match([t('profiles.drawer.skills.title'), 'skill', 'allowlist', '技能', '白名单']),
  }
}

export interface ProfileOverrideSummary {
  effectiveDisplay: string
  sourceLabel: string
  resolvedTierTarget?: string
  layers: OverrideChainLayer[]
}

export function buildProfileOverrideSummary(input: {
  form: ProfileFormState
  modelDefaults?: ModelCatalogDefaults
  catalog?: Pick<HostModelsSlice, 'models' | 'modelTiers' | 'modelThinkingLevels'>
  conversations: ReadonlyArray<ConversationSummary>
  t: WebMessageTranslator
}): ProfileOverrideSummary {
  const profileLike: Profile = {
    id: input.form.id || 'draft',
    model: input.form.model || undefined,
    defaultModel: input.form.model || undefined,
    thinkingLevel: input.form.thinkingLevel || undefined,
  }
  const defaultInfo =
    input.modelDefaults?.defaultModel !== undefined || input.modelDefaults?.defaultThinkingLevel !== undefined
      ? {
          defaultModel: input.modelDefaults.defaultModel ?? '',
          defaultThinkingLevel: input.modelDefaults.defaultThinkingLevel ?? '',
        }
      : null
  const effective = resolveEffectiveProfileModel(profileLike, defaultInfo, input.catalog)
  let resolvedTierTarget: string | undefined
  if (effective.model && parseModelTierRef(effective.model) !== undefined) {
    const tierId = effective.model.slice(`${MODEL_TIER_PREFIX}/`.length)
    const tier = input.catalog?.modelTiers?.find((item) => item.id === tierId)
    if (tier?.model) resolvedTierTarget = tier.model
  }

  let sessionOverrideCount = 0
  let tempOverrideCount = 0
  const profileId = input.form.id.trim()
  if (profileId !== '') {
    for (const c of input.conversations) {
      if (c.profileId !== profileId || c.tags?.includes('archived')) continue
      if (c.runtimeModelOverride === true) tempOverrideCount += 1
      if (typeof c.modelOverride === 'string' && c.modelOverride.trim() !== '') sessionOverrideCount += 1
    }
  }

  const globalModel = input.modelDefaults?.defaultModel?.trim() ?? ''
  const profileBound = input.form.model.trim()
  const effectiveDisplay = effective.model
    ? `${effective.model}${effective.thinkingLevel ? ` (${effective.thinkingLevel})` : ''}`
    : input.t('profiles.drawer.overrideUnset')
  const sourceLabel =
    effective.source === 'bound'
      ? input.t('profiles.drawer.overrideSourceProfile')
      : effective.source === 'global'
        ? input.t('profiles.drawer.overrideSourceGlobal')
        : input.t('profiles.drawer.overrideUnset')

  const layers: OverrideChainLayer[] = [
    {
      id: 'global',
      label: input.t('profiles.override.layerGlobal'),
      value: globalModel || input.t('profiles.drawer.overrideUnset'),
      state: globalModel === '' ? 'unset' : profileBound !== '' ? 'overridden' : 'active',
    },
    {
      id: 'profile',
      label: input.t('profiles.override.layerProfile'),
      value: profileBound !== '' ? profileBound : input.t('profiles.override.followGlobal'),
      state: profileBound !== '' ? 'active' : 'unset',
    },
    {
      id: 'session',
      label: input.t('profiles.override.layerSession'),
      value:
        sessionOverrideCount > 0
          ? input.t('profiles.override.activeCount', { count: sessionOverrideCount })
          : input.t('profiles.override.none'),
      state: sessionOverrideCount > 0 ? 'summary' : 'unset',
    },
    {
      id: 'temp',
      label: input.t('profiles.override.layerTemp'),
      value:
        tempOverrideCount > 0
          ? input.t('profiles.override.activeCount', { count: tempOverrideCount })
          : input.t('profiles.override.none'),
      state: tempOverrideCount > 0 ? 'summary' : 'unset',
    },
  ]

  return { effectiveDisplay, sourceLabel, resolvedTierTarget, layers }
}
