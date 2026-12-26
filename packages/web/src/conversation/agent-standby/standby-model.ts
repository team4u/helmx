import type { WebMessageTranslator } from '../../i18n/catalog.js'
import {
  MODEL_TIER_PREFIX, formatModelDisplay, type ModelDisplayResolver, parseModelTierRef,
  type ConversationInit, type HostModelsSlice, type Profile,
} from '@helmx/protocol/browser'
import { resolveEffectiveThinkingLevel } from '@helmx/plugin-client/pure'
import type { AgentTarget } from '../../lib/target-path-model.js'
import { envDraftError, parseCompactSlashCommand, type EnvDraft } from '../composer-model.js'
import type { StandbyDraftState } from './standby-drafts.js'

const firstNonEmpty = (...values: ReadonlyArray<string | undefined>): string | undefined =>
  values.find((v) => v !== undefined && v !== '')

export const inheritedEnvOf = (target: { nodeId?: string; cwd?: string }): { nodeId?: string; cwd?: string } => ({
  ...(target.nodeId ? { nodeId: target.nodeId } : {}),
  ...(target.cwd ? { cwd: target.cwd } : {}),
})

/** Route coordinates survive a cleared draft. Only an explicit edit shadows them. */
export function resolveStandbyDraft(draft: StandbyDraftState, target: Pick<AgentTarget, 'nodeId' | 'cwd'>): StandbyDraftState {
  if (draft.envCustomized || (!target.nodeId && !target.cwd)) return draft
  return { ...draft, envCustomized: true, envNodeId: target.nodeId, envCwd: target.cwd }
}

type StandbyManageAction = { kind: 'clear-draft' } | { kind: 'needs-conversation'; command: string } | null
export function standbyManageAction(payload: string): StandbyManageAction {
  const cmd = payload.trim()
  if (cmd === '/new') return { kind: 'clear-draft' }
  if (cmd === '/clear' || parseCompactSlashCommand(cmd) !== null) {
    return { kind: 'needs-conversation', command: cmd === '/clear' ? '/clear' : '/compact' }
  }
  return null
}

export const resolveStandbyEffectiveModel = (
  draftModel: string | undefined,
  profileModel: string | undefined,
  globalDefaultModel: string | undefined,
): string | undefined => firstNonEmpty(draftModel, profileModel, globalDefaultModel)

export type StandbyModelReadiness = 'ready' | 'no-usable-models' | 'no-default-model'
export function resolveStandbyModelReadiness(input: {
  readonly catalogLoaded: boolean
  readonly hasUsableModel: boolean
  readonly effectiveModel: string | undefined
  readonly nextTurnModel: string | undefined
}): StandbyModelReadiness {
  if (!input.catalogLoaded) return 'ready'
  if ((input.effectiveModel?.trim() ?? '') !== '' || (input.nextTurnModel?.trim() ?? '') !== '') return 'ready'
  return input.hasUsableModel ? 'no-default-model' : 'no-usable-models'
}

export const resolveStandbyThinkingLevel = (
  levels: ReadonlyArray<string>,
  draftLevel: string | undefined,
  perModelDefaultLevel: string | undefined,
  profileLevel: string | undefined,
  globalDefaultLevel: string | undefined,
): string => resolveEffectiveThinkingLevel(levels, firstNonEmpty(draftLevel, perModelDefaultLevel, profileLevel, globalDefaultLevel) ?? '')

export const standbyEnvError = (
  draft: Pick<StandbyDraftState, 'envCustomized' | 'envNodeId' | 'envCwd'>,
  t: WebMessageTranslator,
): string | null =>
  draft.envCustomized ? envDraftError({ nodeId: draft.envNodeId || 'local', cwd: draft.envCwd ?? '' } satisfies EnvDraft, t) : null

export interface StandbyModelDefaultEnv {
  readonly nodeId?: string
  readonly cwd?: string
}

export function resolveStandbyModelDefaultEnv(
  effectiveModel: string | undefined,
  catalog: Pick<HostModelsSlice, 'models' | 'modelTiers'> | undefined,
): StandbyModelDefaultEnv | undefined {
  const ref = effectiveModel?.trim() ?? ''
  if (ref === '' || catalog === undefined) return undefined
  const isTier = parseModelTierRef(ref) !== undefined
  const tier = isTier ? catalog.modelTiers?.find(item => `${MODEL_TIER_PREFIX}/${item.id}` === ref) : undefined
  if (isTier && !tier) return undefined
  const model = catalog.models.find(item => item.id === (tier?.model ?? ref))
  const nodeId = tier?.defaultNodeId?.trim() || model?.defaultNodeId?.trim()
  const cwd = tier?.defaultCwd?.trim() || model?.defaultCwd?.trim()
  return nodeId || cwd ? { ...(nodeId && { nodeId }), ...(cwd && { cwd }) } : undefined
}

export interface StandbyDefaultEnv {
  nodeId: string
  cwd?: string
}

/** Single source of truth for the environment shown on the standby page and used by conversation creation. */
export function resolveStandbyDefaultEnv(
  draft: Pick<StandbyDraftState, 'envCustomized' | 'envNodeId' | 'envCwd'>,
  profile?: Pick<Profile, 'nodeId' | 'cwd'>,
  modelDefaultEnv?: StandbyModelDefaultEnv,
): StandbyDefaultEnv {
  if (draft.envCustomized) {
    const cwd = (draft.envCwd ?? '').trim()
    return { nodeId: draft.envNodeId || 'local', ...(cwd ? { cwd } : {}) }
  }
  const nodeId = modelDefaultEnv?.nodeId ?? profile?.nodeId ?? 'local'
  const cwd = modelDefaultEnv?.cwd ??
    (profile === undefined || profile.nodeId === undefined || profile.nodeId === nodeId ? profile?.cwd?.trim() || undefined : undefined)
  return { nodeId, ...(cwd ? { cwd } : {}) }
}

export function buildStandbyCreateInit(
  profileId: string,
  draft: Pick<StandbyDraftState, 'envCustomized' | 'envNodeId' | 'envCwd' | 'model'>,
  modelDefaultEnv?: StandbyModelDefaultEnv,
  profile?: Pick<Profile, 'nodeId' | 'cwd'>,
): ConversationInit {
  const envInit = resolveStandbyDefaultEnv(draft, profile, modelDefaultEnv)
  return { profileId, ...envInit, ...(draft.model ? { model: draft.model } : {}) }
}

export interface StandbyProfileOption {
  profileId: string
  label: string
  remoteNodeId: string | null
  cwd?: string
  boundModel?: string
  boundModelShort?: string
  tags: ReadonlyArray<string>
}

export function buildStandbyProfileOptions(
  candidates: ReadonlyArray<{ profileId: string; label: string }>,
  profiles: ReadonlyArray<Profile>,
  displayModel: ModelDisplayResolver = formatModelDisplay,
): StandbyProfileOption[] {
  const byId = new Map(profiles.map((p) => [p.id, p] as const))
  return candidates.map((c) => {
    const p = byId.get(c.profileId)
    const cwd = p?.cwd?.trim() || undefined
    const boundModel = p?.model?.trim() || undefined
    const boundModelShort = displayModel(boundModel).name
    return {
      profileId: c.profileId,
      label: c.label,
      remoteNodeId: p?.nodeId && p.nodeId !== 'local' ? p.nodeId : null,
      ...(cwd ? { cwd } : {}),
      ...(boundModel ? { boundModel } : {}),
      ...(boundModelShort ? { boundModelShort } : {}),
      tags: p?.tags ?? [],
    }
  })
}

export function filterStandbyProfileOptions(options: ReadonlyArray<StandbyProfileOption>, query: string): StandbyProfileOption[] {
  const q = query.trim().toLowerCase()
  if (q === '') return [...options]
  return options.filter((o) =>
    [o.label, o.profileId, o.remoteNodeId, o.cwd, o.boundModel, o.boundModelShort, ...o.tags].some((v) => v != null && v.toLowerCase().includes(q)),
  )
}

export function formatStandbyProfileMeta(o: Pick<StandbyProfileOption, 'profileId' | 'label' | 'cwd' | 'boundModelShort'>): string {
  const parts: string[] = []
  if (o.label.trim().toLowerCase() !== o.profileId.trim().toLowerCase()) parts.push(o.profileId)
  if (o.cwd) parts.push(o.cwd)
  if (o.boundModelShort) parts.push(o.boundModelShort)
  return parts.join(' · ')
}

export const stepStandbyProfileIndex = (current: number, length: number, delta: 1 | -1): number =>
  length <= 0 ? -1 : current < 0 || current >= length ? (delta > 0 ? 0 : length - 1) : (current + delta + length) % length

export function initialStandbyProfileActiveIndex(
  options: ReadonlyArray<Pick<StandbyProfileOption, 'profileId'>>,
  currentProfileId: string | undefined,
  query: string,
): number {
  if (options.length === 0) return -1
  if (query.trim() !== '') return 0
  const idx = options.findIndex((o) => o.profileId === currentProfileId)
  return idx >= 0 ? idx : 0
}
