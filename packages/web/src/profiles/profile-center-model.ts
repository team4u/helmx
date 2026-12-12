import type {
  ConversationSummary,
  CoreRpcInput,
  HostModelsSlice,
  PluginSummary,
  Profile,
  ProfileStarterPrompt,
  PromptModelScope,
} from '@helmx/protocol/browser'
import {
  PROFILE_STARTERS_MAX_ITEMS,
  PROFILE_STARTER_LABEL_MAX_LENGTH,
  PROFILE_STARTER_PROMPT_MAX_LENGTH,
  formatModelShortName,
  hasTemplateSlots,
  isValidCoreOwnerId,
} from '@helmx/protocol/browser'
import { resolveDefaultChainThinkingLevel } from '@helmx/plugin-client/pure'
import { coreRpc } from '../lib/api.js'
import { isPluginSummaryActive } from '../lib/live-state.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { matchesNormalizedQuery } from '../ui/resource-center-model.js'

declare module '@helmx/protocol/browser' {
  interface Profile {
    description?: string
    defaultModel?: string
    isSystem?: boolean
  }
}

export type { Profile } from '@helmx/protocol/browser'
export type ProfileCategoryTab = 'all' | 'system' | 'custom'
export interface ProfileCategoryCounts { all: number; system: number; custom: number }

export function buildProfileCategoryTabs(t: WebMessageTranslator): Array<{ key: ProfileCategoryTab; label: string }> {
  return [
    { key: 'all', label: t('common.all') },
    { key: 'system', label: t('common.builtIn') },
    { key: 'custom', label: t('profiles.tab.custom') },
  ]
}

export const isSystemProfile = (p: Profile): boolean => Boolean(p.isSystem || p.managedByPlugin)
export const resolveProfileModel = (p: Profile): string | undefined => p.defaultModel ?? p.model
export const formatShortModelName = (model: string | undefined): string | undefined =>
  formatModelShortName(model) || undefined

export function filterProfiles(
  profiles: Profile[],
  { query, categoryTab }: { query: string; categoryTab: ProfileCategoryTab },
): Profile[] {
  return profiles.filter((p) => {
    if (categoryTab === 'system' && !isSystemProfile(p)) return false
    if (categoryTab === 'custom' && isSystemProfile(p)) return false
    return matchesNormalizedQuery(query, [
      p.id, p.name, p.description, resolveProfileModel(p), p.system, ...(p.tags ?? []), ...(p.skills ?? []),
    ])
  })
}

export function buildProfileCategoryCounts(profiles: Profile[]): ProfileCategoryCounts {
  let system = 0
  for (const p of profiles) if (isSystemProfile(p)) system++
  return { all: profiles.length, system, custom: profiles.length - system }
}

export function profileIdValid(id: string): boolean {
  return id !== 'new' && id !== 'templates' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(id)
}

export interface StarterDraft {
  label: string
  prompt: string
  pinToEmpty?: boolean
  autoSend?: boolean
  model?: string
  thinkingLevel?: string
  modelScope?: PromptModelScope
}

const codePoints = (text: string): number => Array.from(text).length

export function validateStarterDraft(draft: StarterDraft, t: WebMessageTranslator): string | null {
  const labelLen = codePoints(draft.label.trim())
  if (labelLen === 0) return t('profiles.starter.error.titleEmpty')
  if (labelLen > PROFILE_STARTER_LABEL_MAX_LENGTH) {
    return t('profiles.starter.error.titleTooLong', { max: PROFILE_STARTER_LABEL_MAX_LENGTH })
  }
  if (draft.prompt.trim() === '') return t('profiles.starter.error.promptWhitespace')
  if (codePoints(draft.prompt) > PROFILE_STARTER_PROMPT_MAX_LENGTH) {
    return t('profiles.starter.error.promptTooLong', { max: PROFILE_STARTER_PROMPT_MAX_LENGTH })
  }
  if (draft.autoSend === true && hasTemplateSlots(draft.prompt)) return t('profiles.starter.error.autoSendWithSlots')
  return null
}

export function validateStarterDrafts(
  drafts: StarterDraft[],
  t: WebMessageTranslator,
): { index: number; error: string } | null {
  for (let i = 0; i < drafts.length; i++) {
    const error = validateStarterDraft(drafts[i]!, t)
    if (error !== null) return { index: i, error }
  }
  return null
}

export function startersToDrafts(starters: ProfileStarterPrompt[] | undefined): StarterDraft[] {
  return (starters ?? []).map((s) => ({
    label: s.label,
    prompt: s.prompt,
    ...(s.pinToEmpty !== undefined ? { pinToEmpty: s.pinToEmpty } : {}),
    ...(s.autoSend === true ? { autoSend: true } : {}),
    ...(s.model !== undefined ? { model: s.model } : {}),
    ...(s.thinkingLevel !== undefined ? { thinkingLevel: s.thinkingLevel } : {}),
    ...(s.modelScope !== undefined ? { modelScope: s.modelScope } : {}),
  }))
}

export const startersAtLimit = (drafts: StarterDraft[]): boolean => drafts.length >= PROFILE_STARTERS_MAX_ITEMS

export interface EffectiveProfileModelInfo {
  model?: string
  thinkingLevel?: string
  source: 'bound' | 'global' | 'unset'
}

const displayableLevel = (level: string): string | undefined => (level !== '' && level !== 'off' ? level : undefined)

export function resolveEffectiveProfileModel(
  profile: Profile,
  defaultModelInfo?: { defaultModel?: string; defaultThinkingLevel?: string } | null,
  catalog?: Pick<HostModelsSlice, 'models' | 'modelTiers' | 'modelThinkingLevels'>,
): EffectiveProfileModelInfo {
  const boundModel = resolveProfileModel(profile)?.trim() ?? ''
  if (boundModel !== '') {
    return {
      model: boundModel,
      thinkingLevel: displayableLevel(resolveDefaultChainThinkingLevel(catalog, boundModel, profile.thinkingLevel)),
      source: 'bound',
    }
  }
  const globalModel = defaultModelInfo?.defaultModel?.trim() ?? ''
  if (globalModel !== '') {
    return {
      model: globalModel,
      thinkingLevel: displayableLevel(
        resolveDefaultChainThinkingLevel(catalog, globalModel, defaultModelInfo?.defaultThinkingLevel),
      ),
      source: 'global',
    }
  }
  return { source: 'unset' }
}

export interface ProfileLocationInfo {
  nodeId: string
  isRemoteNode: boolean
  isPinnedNode: boolean
  cwd?: string
}

export function formatProfileLocation(profile: Profile): ProfileLocationInfo {
  const pinned = profile.nodeId?.trim() || ''
  const isPinnedNode = pinned !== ''
  const nodeId = isPinnedNode ? pinned : 'local'
  return {
    nodeId,
    isRemoteNode: isPinnedNode && nodeId !== 'local',
    isPinnedNode,
    cwd: profile.cwd?.trim() || undefined,
  }
}

export interface ProfileActivitySummary {
  conversationCount: number
  workingCount: number
  blockedCount: number
  errorCount: number
  managingPluginDisabled: boolean
  stateKind: 'working' | 'blocked' | 'error' | 'plugin-disabled' | 'active' | 'idle'
  stateLabel: string
}

export function summarizeProfileActivity(
  profile: Profile,
  conversations: ConversationSummary[] = [],
  plugins: PluginSummary[] = [],
  t: WebMessageTranslator,
): ProfileActivitySummary {
  let conversationCount = 0
  let workingCount = 0
  let blockedCount = 0
  let errorCount = 0
  for (const conv of conversations) {
    if (conv.profileId !== profile.id) continue
    conversationCount++
    if (conv.status === 'working') workingCount++
    else if (conv.status === 'blocked') blockedCount++
    else if (conv.status === 'error') errorCount++
  }

  const managingPlugin =
    profile.managedByPlugin && !isValidCoreOwnerId(profile.managedByPlugin)
      ? plugins.find((plugin) => plugin.id === profile.managedByPlugin)
      : undefined
  const managingPluginDisabled = Boolean(managingPlugin && !isPluginSummaryActive(managingPlugin))
  const base = { conversationCount, workingCount, blockedCount, errorCount, managingPluginDisabled }

  if (managingPluginDisabled) {
    return { ...base, stateKind: 'plugin-disabled', stateLabel: t('profiles.activity.pluginDisabled') }
  }
  if (workingCount > 0) {
    return {
      ...base,
      stateKind: 'working',
      stateLabel:
        workingCount > 1
          ? t('profiles.activity.runningCount', { count: workingCount })
          : t('profiles.activity.running'),
    }
  }
  if (blockedCount > 0) {
    return {
      ...base,
      stateKind: 'blocked',
      stateLabel:
        blockedCount > 1
          ? t('profiles.activity.pendingApprovalCount', { count: blockedCount })
          : t('profiles.activity.pendingApproval'),
    }
  }
  if (errorCount > 0) {
    return {
      ...base,
      stateKind: 'error',
      stateLabel:
        errorCount > 1 ? t('profiles.activity.errors', { count: errorCount }) : t('profiles.activity.hasErrors'),
    }
  }
  if (conversationCount > 0) {
    return { ...base, stateKind: 'active', stateLabel: t('profiles.activity.conversations', { count: conversationCount }) }
  }
  return { ...base, stateKind: 'idle', stateLabel: t('profiles.activity.standingBy') }
}

export const profilesApi = {
  get: (id: string) => coreRpc.call('profiles.get', { id }),
  create: (profile: Profile) => coreRpc.call('profiles.create', profile as CoreRpcInput<'profiles.create'>),
  update: (id: string, profile: Omit<Profile, 'id'> & { id?: string }) =>
    coreRpc.call('profiles.update', { profileId: id, ...profile } as CoreRpcInput<'profiles.update'>),
  delete: (id: string) => coreRpc.call('profiles.delete', { id }),
}

export const PROFILE_SKILL_SEARCH_THRESHOLD = 5

export interface ProfileSaveInput {
  id: string
  name?: string
  model?: string
  thinkingLevel?: string
  nodeId?: string
  cwd?: string
  restrictToCwd?: boolean
  system?: string
  skills?: string[]
  starters?: StarterDraft[]
  tags?: string[]
  source?: Profile | null
  isNew: boolean
  includeSystem?: boolean
}

export function buildProfileSavePayload(input: ProfileSaveInput): Profile {
  const payload: Profile = { id: input.id.trim() }
  const source = !input.isNew ? (input.source ?? undefined) : undefined

  if (input.tags !== undefined) payload.tags = [...input.tags]
  else if (source?.tags !== undefined) payload.tags = [...source.tags]
  else if (source !== undefined) payload.tags = []
  if (source?.managedByPlugin !== undefined) payload.managedByPlugin = source.managedByPlugin

  for (const field of ['name', 'model', 'thinkingLevel', 'nodeId', 'cwd'] as const) {
    const val = input[field]?.trim()
    if (val) payload[field] = val
  }
  if (input.restrictToCwd !== undefined) payload.restrictToCwd = input.restrictToCwd
  if (input.skills !== undefined) payload.skills = [...input.skills]

  if (input.starters !== undefined) {
    if (input.starters.length > 0) {
      payload.starters = input.starters.map((s) => {
        const model = s.model?.trim()
        const thinkingLevel = s.thinkingLevel?.trim()
        return {
          label: s.label.trim(),
          prompt: s.prompt,
          ...(s.pinToEmpty === false ? { pinToEmpty: false } : {}),
          ...(s.autoSend === true && !hasTemplateSlots(s.prompt) ? { autoSend: true } : {}),
          ...(model ? { model } : {}),
          ...(thinkingLevel ? { thinkingLevel } : {}),
          ...((model || thinkingLevel) && s.modelScope !== undefined ? { modelScope: s.modelScope } : {}),
        }
      })
    } else if (!input.isNew) {
      payload.starters = []
    }
  }

  if (input.isNew || input.includeSystem) payload.system = input.system ?? ''
  return payload
}
