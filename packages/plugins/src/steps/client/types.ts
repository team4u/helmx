/** Client-local constants & contract types for builtin:steps (type-only import from `../contracts.js`). */
export type {
  StepItem,
  StepStatus,
  StepsSessionView,
  StepsSettledOutcome,
  StepsToolPresentationMeta,
} from '../contracts.js'

export const STEPS_PLUGIN_ID = 'builtin:steps' as const
export const STEPS_SESSION_DOC = 'steps' as const
export const STEPS_TOOL_UPDATE = 'update_steps' as const
