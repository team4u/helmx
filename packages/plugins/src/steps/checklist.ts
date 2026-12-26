/** Display and durable snapshots share a shape. Only durable records enforce item and title limits. */
import type { ConversationSummary } from '@helmx/protocol/browser'
import type { StepItem, StepsToolPresentationMeta } from './contracts.js'

export const STEPS_PLUGIN_ID = 'builtin:steps' as const
export const STEPS_RECORD_DOC = 'steps-record' as const
export const STEPS_SESSION_DOC = 'steps' as const
export const STEPS_TOOL_UPDATE = 'update_steps' as const
export const STEPS_MAX_ITEMS = 12 as const
export const STEPS_TITLE_MAX_CHARS = 120 as const
export const STEP_STATUSES = ['pending', 'in_progress', 'done', 'skipped', 'failed'] as const
export const STEPS_SETTLED_OUTCOMES = ['completed', 'failed', 'aborted'] as const
const statuses: ReadonlySet<string> = new Set(STEP_STATUSES)
export const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
export const isStepStatus = (value: unknown): value is StepItem['status'] => typeof value === 'string' && statuses.has(value)
export const isSettledOutcome = (value: unknown): value is (typeof STEPS_SETTLED_OUTCOMES)[number] =>
  STEPS_SETTLED_OUTCOMES.some(outcome => value === outcome)

export type StepsConversation = Pick<ConversationSummary, 'parentConversationId' | 'ownedBy'>
export function isStepsConversationEligible(conversation: StepsConversation | undefined): boolean {
  return conversation !== undefined && conversation.parentConversationId === undefined
}

export const isStepTerminalStatus = (status: StepItem['status']): boolean =>
  status === 'done' || status === 'skipped' || status === 'failed'

export const isStepsAllTerminal = (steps: ReadonlyArray<Pick<StepItem, 'status'>>): boolean =>
  steps.length > 0 && steps.every((step) => isStepTerminalStatus(step.status))

export function parseStepItems(raw: unknown, source: 'durable' | 'display'): StepItem[] | undefined {
  const durable = source === 'durable'
  if (!Array.isArray(raw) || (durable && raw.length > STEPS_MAX_ITEMS)) return undefined
  const out: StepItem[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined
    const { title: rawTitle, status }: Record<string, unknown> = item
    const title = typeof rawTitle === 'string' ? rawTitle.trim() : ''
    if (!title || !isStepStatus(status)) return undefined
    if (durable && (title.length > STEPS_TITLE_MAX_CHARS || CONTROL_CHAR_RE.test(title))) return undefined
    out.push({ title, status })
  }
  return out
}

export function summarizeStepItems(steps: readonly StepItem[]) {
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

export function buildStepsPresentationMeta(steps: ReadonlyArray<StepItem>, version: number): StepsToolPresentationMeta {
  const c = summarizeStepItems(steps)
  return {
    summary: steps.length === 0
      ? { en: 'Cleared checklist', 'zh-CN': '已清空清单' }
      : { en: `${c.done}/${steps.length} done`, 'zh-CN': `已完成 ${c.done}/${steps.length}` },
    version, total: steps.length, done: c.done, inProgressCount: c.inProgress, failedCount: c.failed, skippedCount: c.skipped,
    allTerminal: isStepsAllTerminal(steps), cleared: steps.length === 0,
    ...(c.firstInProgress !== undefined ? { inProgressTitle: c.firstInProgress } : {}),
    steps: steps.map(({ title, status }) => ({ title, status })),
  }
}
