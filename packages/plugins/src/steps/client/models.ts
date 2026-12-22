/** Pure runtime parsers, eligibility guards, and presentation view models for builtin:steps client. */
import { isNonNegInt, isPosInt, isRecord } from '@helmx/plugin-client'
import type { BadgeTone, StatusLightTone } from '@helmx/ui'
import type { ConversationStatus, ConversationSummary } from '@helmx/protocol/browser'
import type { StepItem, StepStatus, StepsSessionView, StepsSettledOutcome, StepsToolPresentationMeta } from './types.ts'

export const DESKTOP_DEFAULT_EXPAND_MIN_WIDTH = 680

const VALID_STEP_STATUSES: ReadonlySet<string> = new Set<StepStatus>(['pending', 'in_progress', 'done', 'skipped', 'failed'])
const VALID_SETTLED_OUTCOMES: ReadonlySet<string> = new Set<StepsSettledOutcome>(['completed', 'failed', 'aborted'])
const TERMINAL_STATUSES: ReadonlySet<StepStatus> = new Set<StepStatus>(['done', 'skipped', 'failed'])

export { isRecord as isPlainObject }
const isPlainObject = isRecord

function parseStepItems(raw: unknown): StepItem[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: StepItem[] = []
  for (const item of raw) {
    if (!isPlainObject(item)) return undefined
    const title = typeof item['title'] === 'string' ? item['title'].trim() : ''
    const status = item['status']
    if (title === '' || typeof status !== 'string' || !VALID_STEP_STATUSES.has(status)) return undefined
    out.push({ title, status: status as StepStatus })
  }
  return out
}

function summarizeStepItems(steps: readonly StepItem[]) {
  let done = 0, failed = 0, skipped = 0, inProgress = 0
  let firstInProgress: string | undefined, firstFailed: string | undefined, firstPending: string | undefined
  for (const s of steps) {
    if (s.status === 'done') done += 1
    else if (s.status === 'failed') { failed += 1; firstFailed ??= s.title }
    else if (s.status === 'skipped') skipped += 1
    else if (s.status === 'in_progress') { inProgress += 1; firstInProgress ??= s.title }
    else if (s.status === 'pending') firstPending ??= s.title
  }
  return { done, failed, skipped, inProgress, firstInProgress, firstFailed, firstPending }
}

export function isStepsEligibleConversation(
  conversation: Pick<ConversationSummary, 'parentConversationId' | 'ownedBy'> | undefined,
): conversation is Pick<ConversationSummary, 'parentConversationId' | 'ownedBy'> {
  return conversation !== undefined && conversation.parentConversationId === undefined
}

export function parseStepsSessionView(raw: unknown): StepsSessionView | undefined {
  if (!isPlainObject(raw)) return undefined
  const steps = parseStepItems(raw['steps'])
  const { version, updatedAt, settledOutcome: settledRaw } = raw
  if (!steps || !isNonNegInt(version) || typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt < 0) {
    return undefined
  }
  const allTerminal =
    typeof raw['allTerminal'] === 'boolean' ? raw['allTerminal'] : steps.length > 0 && steps.every((s) => TERMINAL_STATUSES.has(s.status))
  const settledOutcome =
    typeof settledRaw === 'string' && VALID_SETTLED_OUTCOMES.has(settledRaw) ? (settledRaw as StepsSettledOutcome) : undefined
  return { steps, version, updatedAt, dismissed: raw['dismissed'] === true, allTerminal, ...(settledOutcome ? { settledOutcome } : {}) }
}

export function parseStepsToolPresentationMeta(raw: unknown): StepsToolPresentationMeta | undefined {
  if (!isPlainObject(raw)) return undefined
  const steps = parseStepItems(raw['steps'])
  if (!steps || !isPosInt(raw['version'])) return undefined
  const c = summarizeStepItems(steps)
  return {
    version: raw['version'], total: steps.length, done: c.done, inProgressCount: c.inProgress,
    failedCount: c.failed, skippedCount: c.skipped,
    allTerminal: steps.length > 0 && steps.every((s) => TERMINAL_STATUSES.has(s.status)),
    cleared: steps.length === 0,
    ...(c.firstInProgress !== undefined ? { inProgressTitle: c.firstInProgress } : {}),
    steps,
  }
}

export function extractFirstErrorLine(result: unknown): string | undefined {
  if (typeof result !== 'string') return undefined
  const line = result.split(/\r?\n/).map((p) => p.trim()).find((p) => p.length > 0)
  return !line ? undefined : line.length > 120 ? `${line.slice(0, 117)}...` : line
}

export type StepsTrayVisualPhase = 'completed' | 'completed_with_failures' | 'working' | 'paused' | 'interrupted' | 'pending'

export interface StepsTraySummary {
  total: number; done: number; failed: number; skipped: number; inProgress: number
  isWorking: boolean; isInterrupted: boolean
  phase: StepsTrayVisualPhase; statusTone: StatusLightTone; badgeTone: BadgeTone; warn: boolean
  activeTitle?: string
}

export function deriveStepsTraySummary(
  view: StepsSessionView, conversationStatus: ConversationStatus | undefined,
): StepsTraySummary {
  const c = summarizeStepItems(view.steps)
  const isWorking = conversationStatus !== undefined ? conversationStatus === 'working' : !view.allTerminal && view.settledOutcome === undefined
  const isInterrupted =
    !view.allTerminal && !isWorking &&
    (view.settledOutcome === 'aborted' || view.settledOutcome === 'failed' || conversationStatus === 'error' || c.inProgress > 0 || view.settledOutcome === 'completed')

  let phase: StepsTrayVisualPhase = 'pending'
  let statusTone: StatusLightTone = 'pending'
  let badgeTone: BadgeTone = 'neutral'
  let warn = false

  if (view.allTerminal) {
    if (c.failed > 0) { phase = 'completed_with_failures'; statusTone = 'failed'; badgeTone = 'err'; warn = true }
    else { phase = 'completed'; statusTone = 'done'; badgeTone = 'ok' }
  } else if (isWorking) {
    phase = statusTone = c.inProgress > 0 ? 'working' : 'pending'
    badgeTone = 'accent'
  } else if (c.failed > 0 || view.settledOutcome === 'failed' || conversationStatus === 'error') {
    phase = 'interrupted'; statusTone = 'failed'; badgeTone = 'err'; warn = true
  } else if (isInterrupted) {
    phase = 'paused'; statusTone = view.settledOutcome === 'aborted' ? 'aborted' : 'blocked'; badgeTone = 'warn'; warn = true
  }

  return {
    total: view.steps.length, done: c.done, failed: c.failed, skipped: c.skipped, inProgress: c.inProgress,
    isWorking, isInterrupted, phase, statusTone, badgeTone, warn,
    activeTitle: c.firstInProgress ?? c.firstFailed ?? c.firstPending,
  }
}

export function resolveStepItemVisualTone(
  status: StepStatus, isWorking: boolean, settledOutcome: StepsSettledOutcome | undefined,
): StatusLightTone {
  if (status === 'done' || status === 'failed' || status === 'pending') return status
  if (status === 'skipped') return 'idle'
  return isWorking ? 'working' : settledOutcome === 'aborted' ? 'aborted' : 'blocked'
}

/**
 * Historical snapshot (tool detail): the status recorded by that very call, verbatim —
 * `in_progress` reads as in progress at that moment, never reinterpreted from the live checklist.
 */
export const resolveStepSnapshotTone = (status: StepStatus): StatusLightTone => resolveStepItemVisualTone(status, true, undefined)

/** Progress badge tone shared by the timeline row and the tool detail: in flight → accent; settled → ok, or neutral when failures remain. */
export const resolveStepsProgressBadgeTone = (meta: StepsToolPresentationMeta): BadgeTone =>
  !meta.allTerminal ? 'accent' : meta.failedCount > 0 ? 'neutral' : 'ok'
