import type { WebMessageTranslator } from '../../i18n/catalog.js'
import {
  formatModelDisplay, type ModelDisplayResolver, type ConversationInit, type DraftScope, type Profile,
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

export interface StandbyDefaultEnv {
  nodeId: string
  cwd?: string
}

type DraftEnvironment = Pick<StandbyDraftState, 'envCustomized' | 'envNodeId' | 'envCwd'>

/** The project directory is a preview. Only the server resolves an implicit workspace. */
export function resolveStandbyDefaultEnv(draft: DraftEnvironment, project?: { nodeId?: string; cwd?: string }): StandbyDefaultEnv {
  const nodeId = (draft.envCustomized ? draft.envNodeId : project?.nodeId) || 'local'
  const cwd = (draft.envCustomized ? draft.envCwd : project?.cwd)?.trim()
  return { nodeId, ...(cwd && { cwd }) }
}

export function buildStandbyCreateInit(
  profileId: string, draft: DraftEnvironment & Pick<StandbyDraftState, 'model'>, scope?: DraftScope, workspaceId?: string,
): ConversationInit {
  const location = workspaceId ? { workspaceId } : draft.envCustomized ? resolveStandbyDefaultEnv(draft) : {}
  return { profileId, ...(scope && { scope }), ...location, ...(draft.model && { model: draft.model }) }
}

export interface StandbyProfileOption {
  profileId: string
  label: string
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
    const boundModel = p?.model?.trim() || undefined
    const boundModelShort = displayModel(boundModel).name
    return {
      profileId: c.profileId,
      label: c.label,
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
    [o.label, o.profileId, o.boundModel, o.boundModelShort, ...o.tags].some((v) => v != null && v.toLowerCase().includes(q)),
  )
}

export function formatStandbyProfileMeta(o: Pick<StandbyProfileOption, 'profileId' | 'label' | 'boundModelShort'>): string {
  const parts: string[] = []
  if (o.label.trim().toLowerCase() !== o.profileId.trim().toLowerCase()) parts.push(o.profileId)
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
