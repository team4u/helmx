/**
 * Pure runtime parsers, eligibility guards, and presentation helpers for builtin:plan client.
 * Zero React or DOM dependencies (Fast Refresh friendly).
 */
import {
  formatErrorMessage, isNonNegInt, isPosInt, isRecord, truncateText, utf8ByteLength,
} from '@helmx/plugin-client'
import type { BadgeTone, StatusLightTone } from '@helmx/ui'
import type { ConversationSummary } from '@helmx/protocol/browser'
import {
  PLAN_HANDOFF_DRAFT_MAX_BYTES, PLAN_HANDOFF_TITLE_MAX_CHARS, PLAN_PLUGIN_ID,
  type PlanApprovedInfo, type PlanDraftSummary, type PlanHandoffDraft, type PlanHandoffKind,
  type PlanHandoffSource, type PlanProposeOutcome, type PlanSessionView, type PlanToolPresentationMeta,
} from './types.ts'

export { isRecord as isPlainObject, utf8ByteLength, formatErrorMessage as errorMessage }
const isPlainObject = isRecord
const isTs = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0
const nonEmpty = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)

const OUTCOME_LIGHT: Record<PlanProposeOutcome, StatusLightTone> = {
  approved: 'done', approved_handoff: 'done', revised: 'pending', cancelled: 'aborted', superseded: 'aborted', error: 'failed',
}
const OUTCOME_BADGE: Record<PlanProposeOutcome, BadgeTone> = {
  approved: 'ok', approved_handoff: 'accent', revised: 'warn', cancelled: 'neutral', superseded: 'neutral', error: 'err',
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

function parseHandoffFields(raw: Record<string, unknown>) {
  const executionModel = nonEmpty(raw['executionModel'])
  const executionProfileId = nonEmpty(raw['executionProfileId'])
  const handoffConversationId = isPosInt(raw['handoffConversationId']) ? raw['handoffConversationId'] : undefined
  return {
    ...(executionModel ? { executionModel } : {}),
    ...(executionProfileId ? { executionProfileId } : {}),
    ...(handoffConversationId !== undefined ? { handoffConversationId } : {}),
  }
}

function parsePlanDraftSummary(raw: unknown): PlanDraftSummary | undefined {
  if (!isPlainObject(raw)) return undefined
  const title = nonEmpty(raw['title'])
  return title && typeof raw['markdown'] === 'string' && isPosInt(raw['version']) && isTs(raw['updatedAt'])
    ? { title, markdown: raw['markdown'], version: raw['version'], updatedAt: raw['updatedAt'] }
    : undefined
}

function parsePlanApprovedInfo(raw: unknown): PlanApprovedInfo | undefined {
  if (!isPlainObject(raw)) return undefined
  const title = nonEmpty(raw['title'])
  const artifactId = nonEmpty(raw['artifactId'])
  const artifactName = nonEmpty(raw['artifactName'])
  if (!title || !artifactId || !artifactName || !isPosInt(raw['version']) || !isTs(raw['approvedAt']) || typeof raw['handoffUsed'] !== 'boolean') {
    return undefined
  }
  return { title, version: raw['version'], artifactId, artifactName, approvedAt: raw['approvedAt'], handoffUsed: raw['handoffUsed'], ...parseHandoffFields(raw) }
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
    return isNonNegInt(raw['lineCount']) && isNonNegInt(raw['charCount'])
      ? { kind: 'save', title, version, lineCount: raw['lineCount'], charCount: raw['charCount'] }
      : undefined
  }
  if (raw['kind'] === 'propose') {
    const outcome = raw['outcome']
    if (typeof outcome !== 'string' || !Object.hasOwn(OUTCOME_LIGHT, outcome)) return undefined
    const artifactId = nonEmpty(raw['artifactId'])
    const artifactName = nonEmpty(raw['artifactName'])
    return {
      kind: 'propose', title, version, outcome: outcome as PlanProposeOutcome,
      ...(artifactId ? { artifactId } : {}), ...(artifactName ? { artifactName } : {}), ...parseHandoffFields(raw),
    }
  }
  return undefined
}

export const extractHandoffConversationId = (raw: unknown): number | undefined =>
  isPlainObject(raw) && isPosInt(raw['conversationId']) ? raw['conversationId'] : undefined

const HANDOFF_KINDS: ReadonlySet<string> = new Set(['plan', 'context', 'goal'])

function parseHandoffSources(raw: unknown): PlanHandoffSource[] {
  if (!Array.isArray(raw)) return []
  const out: PlanHandoffSource[] = []
  for (const item of raw) {
    if (!isPlainObject(item) || !isPosInt(item['entryId'])) continue
    const role = item['role']
    if (role !== 'user' && role !== 'assistant' && role !== 'tool') continue
    out.push({ entryId: item['entryId'], role })
  }
  return out
}

export const needsConfirmation = ({ kind, goal }: Pick<PlanHandoffDraft, 'kind' | 'goal'>) => kind === 'goal' || goal !== ''

/** Tolerantly decode a `handoff_draft` response; `draft` is only required when the user must confirm (goal-driven). */
export function parseHandoffDraft(raw: unknown): PlanHandoffDraft | undefined {
  if (!isPlainObject(raw)) return undefined
  const sourceConversationId = isPosInt(raw['sourceConversationId']) ? raw['sourceConversationId'] : undefined
  const profileId = nonEmpty(raw['profileId'])
  const nodeId = nonEmpty(raw['nodeId'])
  const kind = typeof raw['kind'] === 'string' && HANDOFF_KINDS.has(raw['kind']) ? (raw['kind'] as PlanHandoffKind) : undefined
  const goal = typeof raw['goal'] === 'string' ? raw['goal'] : undefined
  const title = nonEmpty(raw['title'])
  const draft = typeof raw['draft'] === 'string' ? raw['draft'] : ''
  if (sourceConversationId === undefined || !profileId || !nodeId || kind === undefined || goal === undefined || !title || typeof raw['cwd'] !== 'string') {
    return undefined
  }
  if (needsConfirmation({ kind, goal }) && draft.trim() === '') return undefined
  const profileName = nonEmpty(raw['profileName'])
  return {
    sourceConversationId, profileId, ...(profileName ? { profileName } : {}), nodeId, cwd: raw['cwd'], kind, goal, title, draft,
    sources: parseHandoffSources(raw['sources']),
  }
}

export type PlanHandoffInputIssue = 'title' | 'draft'

/** Validate the user-confirmed opening message against the server's `handoff` input bounds before submitting. */
export function validateHandoffDraftInput(title: string, text: string): PlanHandoffInputIssue | undefined {
  const trimmedTitle = title.trim()
  if (trimmedTitle === '' || trimmedTitle.length > PLAN_HANDOFF_TITLE_MAX_CHARS) return 'title'
  if (text.trim() === '' || utf8ByteLength(text) > PLAN_HANDOFF_DRAFT_MAX_BYTES) return 'draft'
  return undefined
}

/** Host action errors carry `code` (CoreRpcError); the server refuses a confirmed draft whose target moved (409). */
export const isHandoffTargetChangedError = (err: unknown): boolean =>
  (isPlainObject(err) && err['code'] === 'handoff_target_changed') || (err instanceof Error && err.message.startsWith('handoff_target_changed'))

export const extractFallbackToolTitle = (input: unknown): string | undefined => (isPlainObject(input) ? nonEmpty(input['title']) : undefined)

/** Plan body carried by this `plan_save` call (`input.markdown`); the tool detail must never borrow the live draft. */
export const extractPlanSaveMarkdown = (input: unknown): string | undefined =>
  isPlainObject(input) && typeof input['markdown'] === 'string' && input['markdown'].trim() !== '' ? input['markdown'] : undefined

/** Plain-text summary carried by this `plan_propose` call (`input.summary`). */
export const extractPlanProposeSummary = (input: unknown): string | undefined => (isPlainObject(input) ? nonEmpty(input['summary']) : undefined)

export function extractFirstErrorLine(result: unknown): string | undefined {
  if (typeof result !== 'string') return undefined
  for (const line of result.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed !== '') return truncateText(trimmed, 200)
  }
  return undefined
}

export type PlanVisualState = 'normal' | 'planning' | 'awaiting'
export const resolvePlanVisualState = (view: Pick<PlanSessionView, 'mode' | 'awaitingApproval'>): PlanVisualState =>
  view.awaitingApproval ? 'awaiting' : view.mode === 'planning' ? 'planning' : 'normal'
export const resolveProposeOutcomeLightTone = (outcome: PlanProposeOutcome): StatusLightTone => OUTCOME_LIGHT[outcome]
export const resolveProposeOutcomeBadgeTone = (outcome: PlanProposeOutcome): BadgeTone => OUTCOME_BADGE[outcome]
