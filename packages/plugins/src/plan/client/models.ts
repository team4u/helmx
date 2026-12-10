/**
 * Pure runtime parsers, eligibility guards, and presentation helpers for builtin:plan client.
 * Zero React or DOM dependencies (Fast Refresh friendly).
 */
import type { BadgeTone, StatusLightTone } from '@helmx/ui'
import type { ConversationSummary } from '@helmx/protocol/browser'
import {
  PLAN_PLUGIN_ID,
  type PlanApprovedInfo,
  type PlanDraftSummary,
  type PlanProposeOutcome,
  type PlanSessionView,
  type PlanToolPresentationMeta,
} from './types.ts'

export const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const isPosInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const isTs = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0
const nonEmpty = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)

const VALID_OUTCOMES = new Set<PlanProposeOutcome>([
  'approved',
  'approved_handoff',
  'revised',
  'cancelled',
  'superseded',
  'error',
])

const OUTCOME_LIGHT: Record<PlanProposeOutcome, StatusLightTone> = {
  approved: 'done',
  approved_handoff: 'done',
  revised: 'pending',
  cancelled: 'aborted',
  superseded: 'aborted',
  error: 'failed',
}

const OUTCOME_BADGE: Record<PlanProposeOutcome, BadgeTone> = {
  approved: 'ok',
  approved_handoff: 'accent',
  revised: 'warn',
  cancelled: 'neutral',
  superseded: 'neutral',
  error: 'err',
}

export const isPlanEligibleConversation = (
  conversation: Pick<ConversationSummary, 'parentConversationId' | 'ownedBy'> | undefined,
): conversation is Pick<ConversationSummary, 'parentConversationId' | 'ownedBy'> =>
  conversation !== undefined && conversation.parentConversationId === undefined

export function isStandbyPlanArmed(draftMeta: Readonly<Record<string, unknown>> | undefined): boolean {
  if (!isPlainObject(draftMeta) || !Object.hasOwn(draftMeta, PLAN_PLUGIN_ID)) return false
  const entry = draftMeta[PLAN_PLUGIN_ID]
  return isPlainObject(entry) && Object.hasOwn(entry, 'mode') && entry['mode'] === 'planning'
}

function parsePlanDraftSummary(raw: unknown): PlanDraftSummary | undefined {
  if (!isPlainObject(raw)) return undefined
  const title = nonEmpty(raw['title'])
  if (!title || typeof raw['markdown'] !== 'string' || !isPosInt(raw['version']) || !isTs(raw['updatedAt'])) {
    return undefined
  }
  return { title, markdown: raw['markdown'], version: raw['version'], updatedAt: raw['updatedAt'] }
}

function parsePlanApprovedInfo(raw: unknown): PlanApprovedInfo | undefined {
  if (!isPlainObject(raw)) return undefined
  const title = nonEmpty(raw['title'])
  const artifactId = nonEmpty(raw['artifactId'])
  const artifactName = nonEmpty(raw['artifactName'])
  if (
    !title ||
    !artifactId ||
    !artifactName ||
    !isPosInt(raw['version']) ||
    !isTs(raw['approvedAt']) ||
    typeof raw['handoffUsed'] !== 'boolean'
  ) {
    return undefined
  }
  const executionModel = nonEmpty(raw['executionModel'])
  const executionProfileId = nonEmpty(raw['executionProfileId'])
  const handoffConversationId = isPosInt(raw['handoffConversationId']) ? raw['handoffConversationId'] : undefined
  return {
    title,
    version: raw['version'],
    artifactId,
    artifactName,
    approvedAt: raw['approvedAt'],
    handoffUsed: raw['handoffUsed'],
    ...(executionModel ? { executionModel } : {}),
    ...(executionProfileId ? { executionProfileId } : {}),
    ...(handoffConversationId !== undefined ? { handoffConversationId } : {}),
  }
}

export function parsePlanSessionView(raw: unknown): PlanSessionView | undefined {
  if (!isPlainObject(raw)) return undefined
  const mode = raw['mode']
  if (mode !== 'normal' && mode !== 'planning') return undefined
  const draft = parsePlanDraftSummary(raw['draft'])
  const rawPrev = parsePlanDraftSummary(raw['previousDraft'])
  const previousDraft = draft && rawPrev && rawPrev.version !== draft.version ? rawPrev : undefined
  const approved = parsePlanApprovedInfo(raw['approved'])
  return {
    mode,
    awaitingApproval: typeof raw['awaitingApproval'] === 'boolean' ? raw['awaitingApproval'] : false,
    ...(draft ? { draft } : {}),
    ...(previousDraft ? { previousDraft } : {}),
    ...(approved ? { approved } : {}),
  }
}

export function parsePlanToolPresentationMeta(raw: unknown): PlanToolPresentationMeta | undefined {
  if (!isPlainObject(raw)) return undefined
  const title = nonEmpty(raw['title'])
  const version = raw['version']
  if (!title || !isPosInt(version)) return undefined

  if (raw['kind'] === 'save') {
    const lineCount = raw['lineCount']
    const charCount = raw['charCount']
    return isNonNegInt(lineCount) && isNonNegInt(charCount)
      ? { kind: 'save', title, version, lineCount, charCount }
      : undefined
  }

  if (raw['kind'] === 'propose') {
    const outcome = raw['outcome']
    if (typeof outcome !== 'string' || !VALID_OUTCOMES.has(outcome as PlanProposeOutcome)) return undefined
    const artifactId = nonEmpty(raw['artifactId'])
    const artifactName = nonEmpty(raw['artifactName'])
    const executionModel = nonEmpty(raw['executionModel'])
    const executionProfileId = nonEmpty(raw['executionProfileId'])
    const handoffConversationId = isPosInt(raw['handoffConversationId']) ? raw['handoffConversationId'] : undefined
    return {
      kind: 'propose',
      title,
      version,
      outcome: outcome as PlanProposeOutcome,
      ...(artifactId ? { artifactId } : {}),
      ...(artifactName ? { artifactName } : {}),
      ...(executionModel ? { executionModel } : {}),
      ...(executionProfileId ? { executionProfileId } : {}),
      ...(handoffConversationId !== undefined ? { handoffConversationId } : {}),
    }
  }
  return undefined
}

export function extractHandoffConversationId(raw: unknown): number | undefined {
  if (!isPlainObject(raw)) return undefined
  return isPosInt(raw['conversationId']) ? raw['conversationId'] : undefined
}

export const extractFallbackToolTitle = (input: unknown): string | undefined =>
  isPlainObject(input) ? nonEmpty(input['title']) : undefined

export function extractFirstErrorLine(result: unknown): string | undefined {
  if (typeof result !== 'string') return undefined
  for (const line of result.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed.length > 200 ? `${trimmed.slice(0, 199)}…` : trimmed
  }
  return undefined
}

export type PlanVisualState = 'normal' | 'planning' | 'awaiting'

export const resolvePlanVisualState = (
  view: Pick<PlanSessionView, 'mode' | 'awaitingApproval'>,
): PlanVisualState => (view.awaitingApproval ? 'awaiting' : view.mode === 'planning' ? 'planning' : 'normal')

export const resolveProposeOutcomeLightTone = (outcome: PlanProposeOutcome): StatusLightTone => OUTCOME_LIGHT[outcome]
export const resolveProposeOutcomeBadgeTone = (outcome: PlanProposeOutcome): BadgeTone => OUTCOME_BADGE[outcome]
