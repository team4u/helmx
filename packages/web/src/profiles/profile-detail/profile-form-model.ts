import { isAbsoluteTargetPath, type ConversationSummary, type HostModelsSlice, type ModelDisplayResolver, type NodeInfo, type ProfileResource } from '@helmx/protocol/browser'
import type { SelectOption } from '@helmx/ui'
import { shallow } from 'zustand/vanilla/shallow'
import type { OverrideChainLayer } from '../../centers/CenterPrimitives.js'
import { countConversationModelOverrides, resolveTierModelTarget } from '../../centers/center-utils.js'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import type { ModelCatalogDefaults } from '../../lib/api.js'
import { buildNodeSelectOptions } from '../../modals/nodes-modal-model.js'
import { isNodeOnline } from '../../nodes/node-center-model.js'
import { matchesNormalizedQuery } from '../../ui/resource-center-model.js'
import { mergeUneditedFields } from '../../ui/use-resource-editor.js'
import {
  buildProfileSavePayload, profilesApi, profileIdValid, resolveEffectiveProfileModel,
  resolveProfileModel, startersToDrafts, validateStarterDrafts, type Profile, type StarterDraft,
} from '../profile-center-model.js'

export interface StarterFormItem extends StarterDraft { key: string }
export interface ProfileFormState {
  id: string; name: string; model: string; thinkingLevel: string; nodeId: string; cwd: string
  restrictToCwd: boolean; system: string; systemEdited: boolean; useAllSkills: boolean
  resources: ProfileResource[]; selectedSkillIds: string[]; starters: StarterFormItem[]; source: Profile | null
}
export interface ProfileFieldValidation { idError?: string; cwdWarning?: string; nodeWarning?: string }
export type ProfileDialogSectionId = 'identity' | 'resources' | 'guardrail' | 'system' | 'starters' | 'skills'
export interface ProfileOverrideSummary { effectiveDisplay: string; sourceLabel: string; resolvedTierTarget?: string; layers: OverrideChainLayer[] }

let nextStarterKey = 1
const nextStarterFormItem = (draft: StarterDraft): StarterFormItem => ({ ...draft, key: `starter-${nextStarterKey++}` })
export const toStarterFormItems = (starters: Profile['starters']): StarterFormItem[] => startersToDrafts(starters).map(nextStarterFormItem)
export const newStarterItem = (): StarterFormItem => nextStarterFormItem({ label: '', prompt: '' })

export function createInitialForm(profile: Profile | null, isNew: boolean, baseline?: ProfileFormState): ProfileFormState {
  if (isNew || !profile) {
    return { id: '', name: '', model: '', thinkingLevel: '', nodeId: '', cwd: '', restrictToCwd: false, system: '', systemEdited: false, useAllSkills: true, resources: [], selectedSkillIds: [], starters: [], source: null }
  }
  return {
    id: profile.id, name: profile.name ?? '', model: resolveProfileModel(profile) ?? '',
    thinkingLevel: profile.thinkingLevel ?? '', nodeId: profile.nodeId ?? '', cwd: profile.cwd ?? '',
    restrictToCwd: profile.restrictToCwd === true, system: profile.system ?? baseline?.system ?? '', systemEdited: false,
    useAllSkills: profile.skills === undefined, selectedSkillIds: Array.isArray(profile.skills) ? [...profile.skills] : [],
    resources: profile.resources ?? [], starters: toStarterFormItems(profile.starters), source: profile,
  }
}

const sortedSkillsKey = (ids: string[]): string => [...ids].sort().join(',')
const sameResources = (a: ProfileResource[], b: ProfileResource[]) => a === b || (a.length === b.length && a.every((item, i) => {
  const other = b[i]
  if (item.kind === 'reference' && other?.kind === 'reference') {
    return item.id === other.id && item.name === other.name && shallow(item.reference, other.reference)
  }
  return shallow(item, other)
}))
const sameStartersDraft = (a: StarterDraft[], b: StarterDraft[]): boolean =>
  a.length === b.length && a.every((item, i) =>
    item.label === b[i]?.label && item.prompt === b[i]?.prompt &&
    (item.pinToEmpty !== false) === (b[i]?.pinToEmpty !== false) && (item.autoSend === true) === (b[i]?.autoSend === true) &&
    (item.model ?? '') === (b[i]?.model ?? '') && (item.thinkingLevel ?? '') === (b[i]?.thinkingLevel ?? '') &&
    (item.modelScope ?? 'nextTurn') === (b[i]?.modelScope ?? 'nextTurn'))
const SCALAR_KEYS = ['id', 'name', 'model', 'thinkingLevel', 'nodeId', 'cwd', 'restrictToCwd', 'useAllSkills'] as const

export function mergeHydratedDetailPreservingEdits(prev: ProfileFormState, initial: ProfileFormState, hydrated: ProfileFormState): ProfileFormState {
  return {
    ...mergeUneditedFields(prev, initial, hydrated),
    system: !prev.systemEdited && prev.system === initial.system ? hydrated.system : prev.system,
    systemEdited: prev.systemEdited,
    selectedSkillIds: sortedSkillsKey(prev.selectedSkillIds) === sortedSkillsKey(initial.selectedSkillIds) ? hydrated.selectedSkillIds : prev.selectedSkillIds,
    resources: sameResources(prev.resources, initial.resources) ? hydrated.resources : prev.resources,
    // Keep editor keys and expansion state when only other settings changed.
    starters: sameStartersDraft(prev.starters, initial.starters) && !sameStartersDraft(prev.starters, hydrated.starters)
      ? hydrated.starters : prev.starters,
    source: hydrated.source,
  }
}

export function isProfileFormDirty(form: ProfileFormState, baseline: ProfileFormState, isNew: boolean): boolean {
  if (isNew) {
    return Boolean(form.id.trim() || form.name.trim() || form.model.trim() || form.thinkingLevel || form.nodeId.trim() ||
      form.cwd.trim() || form.resources.length || form.restrictToCwd || form.system.trim() || !form.useAllSkills || form.selectedSkillIds.length || form.starters.length)
  }
  return SCALAR_KEYS.some((k) => form[k] !== baseline[k]) || form.systemEdited || form.system !== baseline.system ||
    !sameResources(form.resources, baseline.resources) || !sameStartersDraft(form.starters, baseline.starters) ||
    sortedSkillsKey(form.selectedSkillIds) !== sortedSkillsKey(baseline.selectedSkillIds)
}

export function validateProfileForm(form: ProfileFormState, isNew: boolean, t: WebMessageTranslator): string | null {
  const id = form.id.trim()
  if (!id) return t('profiles.drawer.error.idRequired')
  if (isNew && !profileIdValid(id)) return t('profiles.drawer.error.idInvalid')
  const starterError = validateStarterDrafts(form.starters, t)
  return starterError === null ? null : t('profiles.drawer.error.starterPrefix', { index: starterError.index + 1, error: starterError.error })
}

export function saveProfileForm(form: ProfileFormState, isNew: boolean): Promise<Profile> {
  const payload = buildProfileSavePayload({
    id: form.id.trim(), name: form.name, model: form.model, thinkingLevel: form.thinkingLevel,
    nodeId: form.nodeId, cwd: form.cwd, resources: form.resources, restrictToCwd: form.restrictToCwd, system: form.system,
    skills: form.useAllSkills ? undefined : form.selectedSkillIds, starters: form.starters,
    source: form.source, isNew, includeSystem: form.systemEdited,
  })
  return isNew ? profilesApi.create(payload) : profilesApi.update(form.id.trim(), payload)
}

export const settleProfileForm = (submitted: ProfileFormState, saved: Profile, current: ProfileFormState): ProfileFormState => ({
  ...current, source: saved,
  ...(current.system === submitted.system ? { system: saved.system ?? submitted.system, systemEdited: false } : {}),
})

export function buildProfileNodeSelectOptions(input: { nodes: ReadonlyArray<NodeInfo>; selectedNodeId: string; t: WebMessageTranslator }): SelectOption<string>[] {
  const nodes = input.nodes.some((n) => n.id === 'local' || n.kind === 'local') ? input.nodes : [{ id: 'local', kind: 'local', online: true } as NodeInfo, ...input.nodes]
  return buildNodeSelectOptions({ nodes, selectedNodeId: input.selectedNodeId, t: input.t, unboundLabel: input.t('profiles.drawer.unboundNode'), unknownNodeLabel: (id) => input.t('profiles.drawer.unknownNode', { id }) })
}

export function validateProfileFieldHints(input: {
  form: ProfileFormState; isNew: boolean; existingProfileIds: ReadonlyArray<string>; nodes: ReadonlyArray<NodeInfo>; t: WebMessageTranslator
}): ProfileFieldValidation {
  const out: ProfileFieldValidation = {}
  const id = input.form.id.trim()
  if (input.isNew && id) {
    if (!profileIdValid(id)) out.idError = input.t('profiles.drawer.error.idInvalid')
    else if (input.existingProfileIds.includes(id)) out.idError = input.t('profiles.drawer.error.idDuplicate', { id })
  }
  const cwd = input.form.cwd.trim()
  if (cwd && !isAbsoluteTargetPath(cwd)) out.cwdWarning = input.t('profiles.drawer.warn.cwdRelative')
  const nodeId = input.form.nodeId.trim()
  if (nodeId && nodeId !== 'local') {
    const found = input.nodes.find((n) => n.id === nodeId)
    if (!found) out.nodeWarning = input.t('profiles.drawer.warn.nodeUnknown', { id: nodeId })
    else if (!isNodeOnline(found)) out.nodeWarning = input.t('profiles.drawer.warn.nodeOffline', { id: nodeId })
  }
  return out
}

export function matchProfileDialogSections(query: string, t: WebMessageTranslator): Record<ProfileDialogSectionId, boolean> {
  const needle = query.trim()
  if (!needle) return { identity: true, resources: true, guardrail: true, system: true, starters: true, skills: true }
  const m = (fields: ReadonlyArray<string>) => matchesNormalizedQuery(needle, fields)
  return {
    identity: m([t('profiles.drawer.field.id'), t('profiles.drawer.field.name'), t('profiles.drawer.field.defaultModel'), t('profiles.drawer.field.defaultNode'), t('common.workingDirectory'), 'id', 'name', 'model', 'node', 'cwd', '模型', '节点', '目录']),
    resources: m([t('profiles.drawer.resources.title'), 'workspace', 'directory', 'cwd', 'file', 'reference', 'note', '工作目录', '文件', '引用', '笔记']),
    guardrail: m([t('profiles.drawer.field.restrictToCwd'), t('profiles.drawer.advancedTitle'), 'restrict', 'cwd', 'guardrail', '高级', '限定', '工作目录']),
    system: m([t('profiles.drawer.system.title'), 'system', 'prompt', 'SYSTEM.md', '提示词', '指令']),
    starters: m([t('profiles.drawer.starters.title'), 'starter', 'template', '引导词', '模板']),
    skills: m([t('profiles.drawer.skills.title'), 'skill', 'allowlist', '技能', '白名单']),
  }
}

export function buildProfileOverrideSummary(input: {
  form: ProfileFormState; modelDefaults?: ModelCatalogDefaults; displayModel?: ModelDisplayResolver
  catalog?: Pick<HostModelsSlice, 'models' | 'modelTiers' | 'modelThinkingLevels'>
  conversations: ReadonlyArray<ConversationSummary>; t: WebMessageTranslator
}): ProfileOverrideSummary {
  const { form, modelDefaults, catalog, conversations, t } = input
  const defaultInfo = modelDefaults?.defaultModel !== undefined || modelDefaults?.defaultThinkingLevel !== undefined
    ? { defaultModel: modelDefaults.defaultModel ?? '', defaultThinkingLevel: modelDefaults.defaultThinkingLevel ?? '' } : null
  const effective = resolveEffectiveProfileModel(
    { id: form.id || 'draft', model: form.model || undefined, defaultModel: form.model || undefined, thinkingLevel: form.thinkingLevel || undefined },
    defaultInfo, catalog,
  )
  const profileId = form.id.trim()
  const { sessionOverrideCount, tempOverrideCount } = profileId ? countConversationModelOverrides(conversations, profileId) : { sessionOverrideCount: 0, tempOverrideCount: 0 }
  const globalModel = modelDefaults?.defaultModel?.trim() ?? ''
  const profileBound = form.model.trim()
  const title = (ref: string) => input.displayModel?.(ref).title ?? ref
  const tierTarget = resolveTierModelTarget(effective.model, catalog)
  return {
    effectiveDisplay: effective.model ? `${title(effective.model)}${effective.thinkingLevel ? ` (${effective.thinkingLevel})` : ''}` : t('profiles.drawer.overrideUnset'),
    sourceLabel: t(effective.source === 'bound' ? 'profiles.drawer.overrideSourceProfile' : effective.source === 'global' ? 'profiles.drawer.overrideSourceGlobal' : 'profiles.drawer.overrideUnset'),
    resolvedTierTarget: tierTarget ? title(tierTarget) : undefined,
    layers: [
      { id: 'global', label: t('profiles.override.layerGlobal'), value: title(globalModel) || t('profiles.drawer.overrideUnset'), state: !globalModel ? 'unset' : profileBound ? 'overridden' : 'active' },
      { id: 'profile', label: t('profiles.override.layerProfile'), value: title(profileBound) || t('profiles.override.followGlobal'), state: profileBound ? 'active' : 'unset' },
      { id: 'session', label: t('profiles.override.layerSession'), value: sessionOverrideCount > 0 ? t('profiles.override.activeCount', { count: sessionOverrideCount }) : t('profiles.override.none'), state: sessionOverrideCount > 0 ? 'summary' : 'unset' },
      { id: 'temp', label: t('profiles.override.layerTemp'), value: tempOverrideCount > 0 ? t('profiles.override.activeCount', { count: tempOverrideCount }) : t('profiles.override.none'), state: tempOverrideCount > 0 ? 'summary' : 'unset' },
    ],
  }
}
