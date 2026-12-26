export const TERMINAL_PLUGIN_ID = 'builtin:terminal' as const
export const TERMINAL_SCREEN_ID = 'workspace' as const
export const TERMINAL_SESSIONS_DOC = 'sessions' as const
export const TERMINAL_PRESETS_DOC = 'presets' as const
export const TERMINAL_SUMMARY_DOC = 'summary' as const
export const TERMINAL_CHANNEL_ID = 'attach' as const
export const PROCESS_STATE_VALUES = ['starting', 'running', 'exited', 'offline', 'error'] as const
export const STATUS_STRATEGY_VALUES = ['shell', 'agent-hook', 'agent-heuristic'] as const
export const AGENT_SIGNAL_KIND_VALUES = ['unknown', 'working', 'needs_attention', 'idle_hint'] as const
export const AGENT_SIGNAL_SOURCE_VALUES = ['none', 'hook', 'osc_bell', 'tmux_meta', 'output_heuristic'] as const
export const AGENT_SIGNAL_CONFIDENCE_VALUES = ['high', 'medium', 'low'] as const
export const TERMINAL_BACKEND_VALUES = ['tmux', 'psmux'] as const
export const TERMINAL_BACKEND_STATUS_VALUES = ['ready', 'missing', 'incompatible', 'error'] as const

export const PROBE_BINARY_PATTERN = /^[A-Za-z0-9._-]{1,64}$/

export function probeBinaryNames(names: readonly string[]): string[] {
  return [...new Set(names.map((name) => name.trim()).filter((name) => PROBE_BINARY_PATTERN.test(name)))]
}

export const MAX_TERMINAL_ATTACHMENT_BYTES = 50 * 1024 * 1024

/** Browser bundles cannot import protocol runtime helpers. Only pass explicit DTO projections. */
export function compactObj<T extends object>(fields: T): T {
  for (const key of Object.keys(fields) as (keyof T)[]) if (fields[key] === undefined) delete fields[key]
  return fields
}
