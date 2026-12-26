/** builtin:steps shared contracts, JSON Schemas, validation, and projection helpers (browser-safe). */
import {
  HelmxError,
  isJsonObject,
  s,
  type ConversationScope,
  type Infer,
} from '@helmx/protocol/browser'
import type { PluginDefinition } from '@helmx/protocol'

import {
  CONTROL_CHAR_RE, STEPS_MAX_ITEMS, STEPS_SETTLED_OUTCOMES, STEPS_TITLE_MAX_CHARS, STEP_STATUSES,
  buildStepsPresentationMeta, isSettledOutcome, isStepStatus, isStepsAllTerminal, parseStepItems,
} from './checklist.js'
export {
  STEPS_MAX_ITEMS, STEPS_PLUGIN_ID, STEPS_RECORD_DOC, STEPS_SESSION_DOC, STEPS_TITLE_MAX_CHARS, STEPS_TOOL_UPDATE,
  STEP_STATUSES, buildStepsPresentationMeta, isStepTerminalStatus, isStepsAllTerminal, isStepsConversationEligible,
} from './checklist.js'

export type StepStatus = (typeof STEP_STATUSES)[number]

export type StepsSettledOutcome = (typeof STEPS_SETTLED_OUTCOMES)[number]
export const STEPS_ELIGIBLE_SCOPE = { topLevelOnly: true } as const satisfies ConversationScope

const isPosInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1

export const STEP_ITEM_SCHEMA = s.object({
  title: s.string({
    minLength: 1,
    maxLength: STEPS_TITLE_MAX_CHARS,
    description: `Short imperative step title (2-6 words, max ${STEPS_TITLE_MAX_CHARS} single-line characters).`,
  }),
  status: s.enum(STEP_STATUSES, { description: 'Current step status.' }),
})

export const UPDATE_STEPS_INPUT_SCHEMA = s.object({
  steps: s.array(STEP_ITEM_SCHEMA, {
    maxItems: STEPS_MAX_ITEMS,
    description: `Full ordered checklist of steps (at most ${STEPS_MAX_ITEMS}; empty array clears the checklist). Replaces any previous list.`,
  }),
})

const stepCountSchema = (description: string) => s.integer({ minimum: 0, maximum: STEPS_MAX_ITEMS, description })

export const STEPS_PRESENTATION_META_SCHEMA = s.object({
  summary: s.object({ en: s.string({ minLength: 1 }), 'zh-CN': s.string({ minLength: 1 }) }),
  version: s.integer({ minimum: 1, description: 'Monotonic checklist revision number.' }),
  total: stepCountSchema('Total number of steps.'),
  done: stepCountSchema('Count of completed steps.'),
  inProgressCount: stepCountSchema('Count of steps currently in progress.'),
  failedCount: stepCountSchema('Count of failed steps.'),
  skippedCount: stepCountSchema('Count of skipped steps.'),
  allTerminal: s.boolean({ description: 'Whether every step is in a terminal state (done, skipped, or failed).' }),
  cleared: s.boolean({ description: 'Whether this update cleared the checklist.' }),
  inProgressTitle: s.optional(s.string({ minLength: 1, maxLength: STEPS_TITLE_MAX_CHARS, description: 'Title of the first active step, if any.' })),
  steps: s.array(STEP_ITEM_SCHEMA, { maxItems: STEPS_MAX_ITEMS, description: 'Snapshot of the ordered checklist items.' }),
})

export const STEPS_SESSION_VIEW_SCHEMA = s.object({
  steps: s.array(STEP_ITEM_SCHEMA, { maxItems: STEPS_MAX_ITEMS, description: 'Ordered list of checklist items.' }),
  version: s.integer({ minimum: 0, description: 'Checklist revision number (0 when empty).' }),
  updatedAt: s.number({ minimum: 0, description: 'Epoch timestamp in milliseconds of the last update.' }),
  dismissed: s.boolean({ description: 'Whether the user dismissed the checklist tray for this version.' }),
  allTerminal: s.boolean({ description: 'Whether every step has reached a terminal state.' }),
  settledOutcome: s.optional(s.enum(STEPS_SETTLED_OUTCOMES, { description: 'Latest settled turn outcome while incomplete steps remain.' })),
})

export type StepItem = Infer<typeof STEP_ITEM_SCHEMA>
export type UpdateStepsInput = Infer<typeof UPDATE_STEPS_INPUT_SCHEMA>
export type StepsToolPresentationMeta = Infer<typeof STEPS_PRESENTATION_META_SCHEMA>
export type StepsSessionView = Infer<typeof STEPS_SESSION_VIEW_SCHEMA>

export interface StepsConversationRecord {
  steps: StepItem[]
  version: number
  updatedAt: number
  dismissedAtVersion?: number
  settledOutcome?: StepsSettledOutcome
}

export type StepsPluginClientAssets = Pick<PluginDefinition, 'clientRoot' | 'prebuiltClientDir'>
export interface StepsPluginOptions { clientAssets?: StepsPluginClientAssets; now?: () => number }

/** True when at least one step exists and every step settled cleanly (`done` or `skipped`, zero `failed`). */
export const isStepsAllCompleted = (steps: ReadonlyArray<Pick<StepItem, 'status'>>): boolean =>
  steps.length > 0 && steps.every((step) => step.status === 'done' || step.status === 'skipped')

export const createEmptyStepsSessionView = (): StepsSessionView => ({
  steps: [], version: 0, updatedAt: 0, dismissed: false, allTerminal: false,
})

export function toStepsSessionView(record: StepsConversationRecord | undefined): StepsSessionView | null {
  if (!record || record.steps.length === 0) return null
  return {
    steps: record.steps.map((s) => ({ title: s.title, status: s.status })),
    version: record.version,
    updatedAt: record.updatedAt,
    dismissed: record.dismissedAtVersion === record.version,
    allTerminal: isStepsAllTerminal(record.steps),
    ...(record.settledOutcome !== undefined ? { settledOutcome: record.settledOutcome } : {}),
  }
}

export const toStepsActionView = (record: StepsConversationRecord | undefined): StepsSessionView =>
  toStepsSessionView(record) ?? createEmptyStepsSessionView()

function normalizeOneStepItem(raw: unknown, index: number, redact?: (text: string) => string): StepItem {
  if (!isJsonObject(raw)) throw new HelmxError('validation_error', `steps[${index}] must be an object`, 400, { index })
  if (!Object.keys(raw).every((k) => k === 'title' || k === 'status')) {
    throw new HelmxError('validation_error', `steps[${index}] contains unsupported properties (only title and status are allowed)`, 400, { index })
  }
  if (typeof raw['title'] !== 'string') {
    throw new HelmxError('validation_error', `steps[${index}].title must be a string`, 400, { index })
  }
  if (CONTROL_CHAR_RE.test(raw['title'])) {
    throw new HelmxError('validation_error', `steps[${index}].title must be single-line plain text without control characters`, 400, { index })
  }
  const trimmed = (redact ? redact(raw['title']) : raw['title']).trim()
  if (trimmed.length === 0 || trimmed.length > STEPS_TITLE_MAX_CHARS) {
    throw new HelmxError('validation_error', `steps[${index}].title must be 1-${STEPS_TITLE_MAX_CHARS} non-whitespace characters`, 400, { index, length: trimmed.length })
  }
  const status = raw['status']
  if (!isStepStatus(status)) {
    throw new HelmxError('validation_error', `steps[${index}].status must be one of: ${STEP_STATUSES.join(', ')}`, 400, { index, status: String(status) })
  }
  return { title: trimmed, status }
}

/** Validate and normalize a full-list replacement array of step items (0..12 items). */
export function normalizeStepItems(raw: unknown, redact?: (text: string) => string): StepItem[] {
  if (!Array.isArray(raw)) throw new HelmxError('validation_error', 'steps must be an array', 400)
  if (raw.length > STEPS_MAX_ITEMS) {
    throw new HelmxError('validation_error', `steps may contain at most ${STEPS_MAX_ITEMS} items (received ${raw.length})`, 400, { count: raw.length, max: STEPS_MAX_ITEMS })
  }
  return raw.map((item, idx) => normalizeOneStepItem(item, idx, redact))
}

/** Compact one-line English confirmation returned to the model (avoids echoing JSON back into context). */
export function formatStepsToolOutput(meta: StepsToolPresentationMeta): string {
  if (meta.cleared) return 'Cleared steps.'
  if (meta.allTerminal && meta.failedCount === 0) return `Updated steps: ${meta.done}/${meta.total} completed.`
  if (meta.inProgressTitle !== undefined) return `Updated steps: ${meta.done}/${meta.total} done, current: ${meta.inProgressTitle}.`
  if (meta.failedCount > 0) return `Updated steps: ${meta.done}/${meta.total} done (${meta.failedCount} failed).`
  return `Updated steps: ${meta.done}/${meta.total} done.`
}

export function parseStepsConversationRecord(raw: unknown): StepsConversationRecord | undefined {
  if (!isJsonObject(raw)) return undefined
  const steps = parseStepItems(raw['steps'], 'durable')
  const version = raw['version']
  const updatedAt = raw['updatedAt']
  if (!steps?.length || !isPosInt(version) || typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt < 0) {
    return undefined
  }
  const dismissedAtVersion = raw['dismissedAtVersion']
  if (dismissedAtVersion !== undefined && !isPosInt(dismissedAtVersion)) return undefined
  const settledOutcome = raw['settledOutcome']
  if (settledOutcome !== undefined && !isSettledOutcome(settledOutcome)) {
    return undefined
  }
  return {
    steps, version, updatedAt,
    ...(dismissedAtVersion !== undefined ? { dismissedAtVersion } : {}),
    ...(settledOutcome !== undefined ? { settledOutcome } : {}),
  }
}

export function parseStepsToolPresentationMeta(raw: unknown): StepsToolPresentationMeta | undefined {
  if (!isJsonObject(raw)) return undefined
  const steps = parseStepItems(raw['steps'], 'durable')
  return steps && isPosInt(raw['version']) ? buildStepsPresentationMeta(steps, raw['version']) : undefined
}
