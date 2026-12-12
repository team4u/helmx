import type { NodeInfo } from '@helmx/protocol/browser'
import type { SelectOption } from '@helmx/ui'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import { buildNodeSelectOptions } from '../../modals/nodes-modal-model.js'
import { mergeUneditedFields } from '../../ui/use-resource-editor.js'
import {
  buildProfileSavePayload,
  profilesApi,
  profileIdValid,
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
