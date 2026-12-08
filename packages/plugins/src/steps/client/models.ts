/**
 * Pure runtime parsers, eligibility guards, and presentation view models for builtin:steps client.
 * Zero React or DOM dependencies (Fast Refresh friendly).
 */
import type { BadgeTone, StatusLightTone } from '@helmx/ui'
import type { ConversationStatus, ConversationSummary } from '@helmx/protocol/browser'
import type { StepItem, StepStatus, StepsSessionView, StepsSettledOutcome, StepsToolPresentationMeta } from './types.ts'

export const DESKTOP_DEFAULT_EXPAND_MIN_WIDTH = 680

const VALID_STEP_STATUSES: ReadonlySet<string> = new Set<StepStatus>(['pending', 'in_progress', 'done', 'skipped', 'failed'])
const VALID_SETTLED_OUTCOMES: ReadonlySet<string> = new Set<StepsSettledOutcome>(['completed', 'failed', 'aborted'])
const TERMINAL_STATUSES: ReadonlySet<StepStatus> = new Set<StepStatus>(['done', 'skipped', 'failed'])

export const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const isSafeIntMin = (v: unknown, min: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min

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
  let done = 0
  let failed = 0
  let skipped = 0
  let inProgress = 0
  let firstInProgress: string | undefined
  let firstFailed: string | undefined
  let firstPending: string | undefined
  for (const step of steps) {
    if (step.status === 'done') done += 1
    else if (step.status === 'failed') {
      failed += 1
      firstFailed ??= step.title
    } else if (step.status === 'skipped') skipped += 1
    else if (step.status === 'in_progress') {
      inProgress += 1
      firstInProgress ??= step.title
    } else if (step.status === 'pending') firstPending ??= step.title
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
  const version = raw['version']
  const updatedAt = raw['updatedAt']
  if (steps === undefined || !isSafeIntMin(version, 0) || typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt < 0) {
    return undefined
  }
  const allTerminal =
    typeof raw['allTerminal'] === 'boolean' ? raw['allTerminal'] : steps.length > 0 && steps.every((s) => TERMINAL_STATUSES.has(s.status))
  const settledRaw = raw['settledOutcome']
  const settledOutcome =
    typeof settledRaw === 'string' && VALID_SETTLED_OUTCOMES.has(settledRaw) ? (settledRaw as StepsSettledOutcome) : undefined
  return {
    steps,
    version,
    updatedAt,
    dismissed: raw['dismissed'] === true,
    allTerminal,
    ...(settledOutcome !== undefined ? { settledOutcome } : {}),
  }
}

export function parseStepsToolPresentationMeta(raw: unknown): StepsToolPresentationMeta | undefined {
  if (!isPlainObject(raw)) return undefined
  const steps = parseStepItems(raw['steps'])
  const version = raw['version']
  if (steps === undefined || !isSafeIntMin(version, 1)) return undefined
  const c = summarizeStepItems(steps)
  return {
    version,
    total: steps.length,
    done: c.done,
    inProgressCount: c.inProgress,
    failedCount: c.failed,
    skippedCount: c.skipped,
    allTerminal: steps.length > 0 && steps.every((s) => TERMINAL_STATUSES.has(s.status)),
    cleared: steps.length === 0,
    ...(c.firstInProgress !== undefined ? { inProgressTitle: c.firstInProgress } : {}),
    steps,
  }
}

export function extractFirstErrorLine(result: unknown): string | undefined {
  if (typeof result !== 'string') return undefined
  const line = result.split(/\r?\n/).map((part) => part.trim()).find((part) => part.length > 0)
  if (line === undefined || line === '') return undefined
  return line.length > 120 ? `${line.slice(0, 117)}...` : line
}

export type StepsTrayVisualPhase = 'completed' | 'completed_with_failures' | 'working' | 'paused' | 'interrupted' | 'pending'

export interface StepsTraySummary {
  total: number
  done: number
  failed: number
  skipped: number
  inProgress: number
  isWorking: boolean
  isInterrupted: boolean
  phase: StepsTrayVisualPhase
  statusTone: StatusLightTone
  badgeTone: BadgeTone
  warn: boolean
  activeTitle?: string
}

export function deriveStepsTraySummary(
  view: StepsSessionView,
  conversationStatus: ConversationStatus | undefined,
): StepsTraySummary {
  const c = summarizeStepItems(view.steps)
  const isWorking = conversationStatus !== undefined ? conversationStatus === 'working' : !view.allTerminal && view.settledOutcome === undefined
  const isInterrupted =
    !view.allTerminal &&
    !isWorking &&
    (view.settledOutcome === 'aborted' ||
      view.settledOutcome === 'failed' ||
      conversationStatus === 'error' ||
      c.inProgress > 0 ||
      view.settledOutcome === 'completed')

  let phase: StepsTrayVisualPhase
  let statusTone: StatusLightTone
  let badgeTone: BadgeTone
  let warn = false

  if (view.allTerminal) {
    if (c.failed > 0) {
      phase = 'completed_with_failures'; statusTone = 'failed'; badgeTone = 'err'; warn = true
    } else {
      phase = 'completed'; statusTone = 'done'; badgeTone = 'ok'
    }
  } else if (isWorking) {
    phase = c.inProgress > 0 ? 'working' : 'pending'
    statusTone = phase
    badgeTone = 'accent'
  } else if (c.failed > 0 || view.settledOutcome === 'failed' || conversationStatus === 'error') {
    phase = 'interrupted'; statusTone = 'failed'; badgeTone = 'err'; warn = true
  } else if (isInterrupted) {
    phase = 'paused'
    statusTone = view.settledOutcome === 'aborted' ? 'aborted' : 'blocked'
    badgeTone = 'warn'
    warn = true
  } else {
    phase = 'pending'; statusTone = 'pending'; badgeTone = 'neutral'
  }

  return {
    total: view.steps.length,
    done: c.done,
    failed: c.failed,
    skipped: c.skipped,
    inProgress: c.inProgress,
    isWorking,
    isInterrupted,
    phase,
    statusTone,
    badgeTone,
    warn,
    activeTitle: c.firstInProgress ?? c.firstFailed ?? c.firstPending,
  }
}

export function resolveStepItemVisualTone(
  status: StepStatus,
  isWorking: boolean,
  settledOutcome: StepsSettledOutcome | undefined,
): StatusLightTone {
  if (status === 'done') return 'done'
  if (status === 'failed') return 'failed'
  if (status === 'skipped') return 'idle'
  if (status === 'pending') return 'pending'
  return isWorking ? 'working' : settledOutcome === 'aborted' ? 'aborted' : 'blocked'
}
