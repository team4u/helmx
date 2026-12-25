/** Pure runtime parsers, eligibility guards, and presentation view models for builtin:steps client. */
import { isNonNegInt, isPosInt, isRecord } from '@helmx/plugin-client'
import type { BadgeTone, StatusLightTone } from '@helmx/ui'
import type { ConversationStatus } from '@helmx/protocol/browser'
import type { StepStatus, StepsSessionView, StepsSettledOutcome, StepsToolPresentationMeta } from './types.ts'

import { isStepsConversationEligible, buildStepsPresentationMeta, isSettledOutcome, isStepsAllTerminal, parseStepItems, summarizeStepItems, type StepsConversation } from '../checklist.js'

export const DESKTOP_DEFAULT_EXPAND_MIN_WIDTH = 680
export { isRecord as isPlainObject }
export const isStepsEligibleConversation = (conv: StepsConversation | undefined): conv is StepsConversation => isStepsConversationEligible(conv)

export function parseStepsSessionView(raw: unknown): StepsSessionView | undefined {
  if (!isRecord(raw)) return undefined
  const steps = parseStepItems(raw['steps'], 'display')
  const { version, updatedAt, settledOutcome: settledRaw } = raw
  if (!steps || !isNonNegInt(version) || typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt < 0) {
    return undefined
  }
  const allTerminal =
    typeof raw['allTerminal'] === 'boolean' ? raw['allTerminal'] : isStepsAllTerminal(steps)
  const settledOutcome =
    isSettledOutcome(settledRaw) ? settledRaw : undefined
  return { steps, version, updatedAt, dismissed: raw['dismissed'] === true, allTerminal, ...(settledOutcome ? { settledOutcome } : {}) }
}

export function parseStepsToolPresentationMeta(raw: unknown): StepsToolPresentationMeta | undefined {
  if (!isRecord(raw)) return undefined
  const steps = parseStepItems(raw['steps'], 'display')
  if (!steps || !isPosInt(raw['version'])) return undefined
  return buildStepsPresentationMeta(steps, raw['version'])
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
