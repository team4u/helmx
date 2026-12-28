export const PLAN_PLUGIN_ID = 'builtin:plan' as const
export const PLAN_SESSION_DOC = 'plan' as const
export const PLAN_BADGES_DOC = 'plan-badges' as const
export const PLAN_PANEL_ID = 'plan' as const
export const PLAN_COMMAND_ID = 'toggle-plan' as const
export const PLAN_COMMAND_SLASH = 'plan' as const
export const PLAN_ACTION_HANDOFF = 'handoff' as const
export const PLAN_ACTION_HANDOFF_DRAFT = 'handoff_draft' as const
export const PLAN_HANDOFF_COMMAND_ID = 'handoff' as const
export const PLAN_HANDOFF_COMMAND_SLASH = 'handoff' as const
export const PLAN_TOOL_SAVE = 'plan_save' as const
export const PLAN_TOOL_PROPOSE = 'plan_propose' as const
export const PLAN_INPUT_META_KEY = PLAN_PLUGIN_ID
export const PLAN_TITLE_MAX_CHARS = 120
export const PLAN_HANDOFF_MAX_BYTES = 131_072
export const PLAN_HANDOFF_SOURCE_ROLES = ['user', 'agent', 'trigger', 'input', 'assistant', 'tool'] as const

function ownField(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key] : undefined
}

export function hasPlanModeInputMeta(meta: unknown): boolean {
  return ownField(ownField(meta, PLAN_INPUT_META_KEY), 'mode') === 'planning'
}
