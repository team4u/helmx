/**
 * Shared backend contracts, constants, domain types, WebSocket protocol frames,
 * and JSON Schemas for `builtin:terminal`.
 *
 * Notice: all JSON Schema `description` fields are kept in plain English
 * to satisfy `plugin-display-metadata.test.ts` execution-copy invariants.
 */

import {
  s,
  SCHEMA_PRIMITIVES,
  type Infer,
  type JsonSchema,
  type LocalizedText,
  type Schema,
  type WorkspaceTabStatusItem,
  type WorkspaceTabStatusTone,
} from '@helmx/protocol/browser'

type ObjectSchemaWithProperties<S extends Schema<unknown>> = S & {
  readonly properties: Record<string, JsonSchema>
}

function asObjectSchema<S extends Schema<unknown>>(schema: S): ObjectSchemaWithProperties<S> {
  return schema as ObjectSchemaWithProperties<S>
}

export const TERMINAL_PLUGIN_ID = 'builtin:terminal' as const
export const TERMINAL_SCREEN_ID = 'workspace' as const
export const TERMINAL_PANEL_ID = 'terminal' as const
export const TERMINAL_CHANNEL_ID = 'attach' as const
export const TERMINAL_SKILL_ID = 'terminal' as const

export const TERMINAL_IDENTITY_DOC = 'identity' as const
export const TERMINAL_SESSIONS_DOC = 'sessions' as const
export const TERMINAL_PRESETS_DOC = 'presets' as const
/** Private durable doc (`public: false`) holding per-session / per-preset launch config (command, args, env). */
export const TERMINAL_LAUNCH_DOC = 'launch' as const
export const TERMINAL_SUMMARY_DOC = 'summary' as const
export const TERMINAL_PREFERENCES_DOC = 'preferences' as const

export const MAX_TERMINALS = 100
export const MAX_PRESETS = 50
export const MAX_SEND_TEXT_BYTES = 65_536
export const MAX_SEND_STEPS = 32
/** Upper bound on named keys per `send` action / WS `{ type: 'keys' }` frame (bounds tmux command fan-out work). */
export const MAX_SEND_KEYS = 32
export const MAX_SEND_STEP_TEXT_BYTES = 4096
export const MAX_SEND_STEPS_TOTAL_DELAY_MS = 30_000
export const MAX_ENTER_DELAY_MS = 5_000
export const DEFAULT_BRACKETED_ENTER_DELAY_MS = 40
export const DEFAULT_TMUX_HISTORY_LIMIT = 10_000
export const MAX_READ_LINES = 500
export const DEFAULT_READ_LINES = 120
export const MAX_READ_OFFSET = 50_000
export const MAX_READ_GREP_LENGTH = 256
export const DEFAULT_READ_CONTEXT_LINES = 2
export const MAX_READ_CONTEXT_LINES = 10
export const MAX_LINE_SCAN_CHARS = 4096
export const DEFAULT_WAIT_TIMEOUT_MS = 60_000
export const MAX_WAIT_TIMEOUT_MS = 300_000
export const MAX_WAIT_MATCH_TEXT_LENGTH = 256
export const MAX_WAIT_MATCHED_LINE_LENGTH = 240
export const MAX_TITLE_LENGTH = 120
export const MAX_SUMMARY_LENGTH = 160
export const MAX_COMMAND_LENGTH = 1024
export const MAX_ARGS_COUNT = 128
export const MAX_ARG_LENGTH = 8192
export const MAX_ENV_ENTRIES = 64
export const MAX_ENV_VALUE_LENGTH = 32_768
export const LITERAL_CHUNK_MAX_BYTES = 256
export const RING_BUFFER_MAX_LINES = 200
export const RING_BUFFER_MAX_BYTES = 128 * 1024
export const MAX_HYDRATION_QUEUE_BYTES = 256 * 1024
/** Byte budget for a single hydration snapshot (oldest scrollback lines are dropped first when exceeded). */
export const MAX_HYDRATION_SNAPSHOT_BYTES = 256 * 1024
export const MAX_CLIENT_BUFFERED_BYTES = 512 * 1024
export const RESIZE_DEBOUNCE_MS = 80
export const STATE_DEBOUNCE_MS = 400
export const SILENCE_HEURISTIC_MS = 3_000
export const PENDING_IDLE_CONFIRM_MS = 1_200
export const SEND_STARTUP_GRACE_MS = 1_500
export const SEND_FAST_RECHECK_MS = 150
export const SCREEN_INSPECT_THROTTLE_MS = 500
export const SCREEN_INSPECT_SETTLE_MS = 800
export const BG_PROCESS_WATCH_INTERVAL_MS = 2_000
export const BG_PROCESS_PROBE_TIMEOUT_MS = 2_000
export const PRESET_MODELS_CACHE_TTL_MS = 5 * 60 * 1000
export const PRESET_MODELS_PROBE_TIMEOUT_MS = 15_000
export const SEND_DEDUP_TTL_MS = 10 * 60 * 1000
export const SEND_DEDUP_MAX_ENTRIES = 200
export const ACTIVE_INTERACTION_BUSY_WINDOW_MS = 30_000
export const CONTROL_COMMAND_TIMEOUT_MS = 5_000
export const DEFAULT_TERMINAL_COLS = 120
export const DEFAULT_TERMINAL_ROWS = 32
export const MIN_TERMINAL_COLS = 10
export const MAX_TERMINAL_COLS = 500
export const MIN_TERMINAL_ROWS = 4
export const MAX_TERMINAL_ROWS = 200

export const MAX_KEYBINDINGS = 64
export const MAX_KEYBINDING_STEPS = 32
export const MAX_MOBILE_TOOLBAR_IDS = 32
export const MAX_STEP_DELAY_MS = 5_000
export const MAX_STEP_TEXT_LENGTH = 4000

/** Valid CLI model identifier passed to preset `modelFlag`. */
export const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/

/** Valid POSIX environment variable key format. */
export const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/

/**
 * Reserved environment variable names that callers and custom presets are
 * strictly forbidden from setting or overriding.
 */
export const RESERVED_ENV_KEYS: ReadonlySet<string> = new Set([
  'HELMX_TOKEN',
  'HELMX_EXECUTION_SCOPE',
  'HELMX_TERMINAL_ID',
  'HELMX_TMUX_SOCKET',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'PSMUX_DATA_DIR',
  'PSMUX_NO_WARM',
])

function buildAllowedNamedKeys(): ReadonlySet<string> {
  const keys = new Set<string>([
    'Enter',
    'Escape',
    'Tab',
    'BTab',
    'BSpace',
    'Up',
    'Down',
    'Left',
    'Right',
    'Home',
    'End',
    'PageUp',
    'PageDown',
  ])
  for (let code = 97; code <= 122; code += 1) {
    const ch = String.fromCharCode(code)
    keys.add(`C-${ch}`)
    keys.add(`M-${ch}`)
  }
  for (let n = 1; n <= 12; n += 1) {
    keys.add(`F${n}`)
  }
  return keys
}

/**
 * Strict allowlist of named keys permitted in `terminal.send` (`keys`) and
 * interactive WS `{ type: 'keys' }` frames. Arbitrary strings are rejected so
 * unvalidated tokens can never be interpolated into tmux commands.
 */
export const ALLOWED_NAMED_KEYS: ReadonlySet<string> = buildAllowedNamedKeys()

export function isAllowedNamedKey(key: string): boolean {
  return ALLOWED_NAMED_KEYS.has(key)
}

// ---------------------------------------------------------------------------
// Shared JSON Schemas & Single-Source Inferred Domain Types
// (plain English descriptions only)
// ---------------------------------------------------------------------------

const DESIRED_STATE_SCHEMA = s.enum(['open', 'closing'] as const, {
  description: 'Persisted desired lifecycle state',
})

const PROCESS_STATE_VALUES = ['starting', 'running', 'exited', 'offline', 'error'] as const

const STATUS_STRATEGY_VALUES = ['shell', 'agent-hook', 'agent-heuristic'] as const

const AGENT_SIGNAL_KIND_SCHEMA = s.enum(['unknown', 'working', 'needs_attention', 'idle_hint'] as const, {
  description: 'Observed agent signal classification',
})

const AGENT_SIGNAL_SOURCE_SCHEMA = s.enum(
  ['none', 'hook', 'osc_bell', 'tmux_meta', 'output_heuristic'] as const,
  { description: 'Origin channel of the observed signal' },
)

const AGENT_SIGNAL_CONFIDENCE_SCHEMA = s.enum(['high', 'medium', 'low'] as const, {
  description: 'Confidence level of the observed signal',
})

const AGENT_SIGNAL_SCHEMA = s.object({
  kind: AGENT_SIGNAL_KIND_SCHEMA,
  source: AGENT_SIGNAL_SOURCE_SCHEMA,
  confidence: AGENT_SIGNAL_CONFIDENCE_SCHEMA,
  summary: s.optional(s.string({ description: 'Sanitized short summary text (at most 160 characters)' })),
  updatedAt: s.number({ description: 'Timestamp in epoch milliseconds when the signal updated' }),
})

const PRESET_MODEL_OPTION_SCHEMA = s.object({
  id: s.string({ description: 'CLI model identifier' }),
  label: s.string({ description: 'Human-readable model display label' }),
})

const PRESET_MODEL_ITEM_SCHEMA = s.extend(PRESET_MODEL_OPTION_SCHEMA, {
  source: s.enum(['static', 'cli'] as const, {
    description: 'Whether this option came from curated static defaults or live CLI probing',
  }),
})

export const TERMINAL_SESSION_SCHEMA = s.object({
  id: s.string({ description: 'Unique terminal identifier' }),
  nodeId: s.string({ description: 'Target compute node ID' }),
  cwd: s.string({ description: 'Working directory on the target node' }),
  title: s.string({ description: 'Display title of the terminal' }),
  presetId: s.string({ description: 'Preset identifier used to launch the terminal' }),
  tmuxSessionName: s.string({ description: 'Isolated tmux session name on the node' }),
  ownerId: s.string({ description: 'Hub instance owner identifier isolating tmux sockets' }),
  generation: s.integer({ description: 'Monotonic restart generation counter for CAS checks' }),
  requestId: s.optional(s.string({ description: 'Optional idempotency request identifier used during creation' })),
  conversationId: s.optional(s.integer({ description: 'Optional associated conversation identifier' })),
  createdAt: s.number({ description: 'Creation timestamp in epoch milliseconds' }),
  desiredState: DESIRED_STATE_SCHEMA,
  model: s.optional(s.string({ description: 'Optional CLI model identifier injected via preset modelFlag' })),
})

export const TERMINAL_VIEW_ITEM_SCHEMA = asObjectSchema(
  s.extend(TERMINAL_SESSION_SCHEMA, {
    processState: s.enum(PROCESS_STATE_VALUES, {
      description: 'Objective OS process lifecycle state',
    }),
    agentSignal: AGENT_SIGNAL_SCHEMA,
    unreadAttention: s.boolean({
      description: 'Whether the terminal has unread attention updates for the user',
    }),
    attachedClients: s.integer({
      description: 'Number of interactive browser clients currently attached',
    }),
    foregroundCommand: s.optional(s.string({ description: 'Current foreground process command reported by tmux' })),
    activeProcess: s.optional(s.string({ description: 'Normalized active process identifier resolved from preset or foreground child process' })),
    paneTitle: s.optional(s.string({ description: 'Current pane title reported by tmux' })),
    cols: s.integer({ description: 'Current terminal width in columns' }),
    rows: s.integer({ description: 'Current terminal height in rows' }),
    exitCode: s.optional(s.nullable(s.integer(), { description: 'Process exit code when exited' })),
    lastActivityAt: s.optional(s.number({ description: 'Last output or input activity timestamp in epoch milliseconds' })),
    errorMessage: s.optional(s.string({ description: 'Diagnostic error message when in error state' })),
    nodeOnline: s.boolean({ description: 'Whether the target compute node is currently online' }),
  }),
)

export const TERMINAL_PRESET_SCHEMA = asObjectSchema(
  s.object({
    id: s.string({ description: 'Unique preset identifier' }),
    name: s.string({ description: 'Human-readable preset display name' }),
    icon: s.optional(s.string({ description: 'HelmxIcon name for the preset' })),
    probeBinary: s.optional(s.string({ description: 'Binary name checked on target nodes via command -v' })),
    statusStrategy: s.optional(
      s.enum(STATUS_STRATEGY_VALUES, { description: 'Signal observation strategy for this preset' }),
    ),
    blockedPatterns: s.optional(
      s.array(s.string(), {
        description: 'Additional prompt substrings indicating blocked waiting for approval',
      }),
    ),
    workingPatterns: s.optional(
      s.array(s.string(), {
        description: 'Additional bottom-pane substrings indicating active work (3..120 printable chars)',
      }),
    ),
    modelFlag: s.optional(
      s.string({ description: 'CLI flag name used to pass a selected model (for example --model)' }),
    ),
    defaultModel: s.optional(s.string({ description: 'Default CLI model identifier suggested for this preset' })),
    models: s.optional(
      s.array(PRESET_MODEL_OPTION_SCHEMA, {
        description: 'Curated static model options supported by this preset',
      }),
    ),
    builtin: s.optional(s.boolean({ description: 'Whether this preset originates from built-in defaults' })),
  }),
)

// 1. list
export const LIST_INPUT_SCHEMA = s.object({
  nodeId: s.optional(s.string({ description: 'Optional compute node ID filter' })),
  conversationId: s.optional(s.integer({ description: 'Optional associated conversation ID filter' })),
})

export const LIST_OUTPUT_SCHEMA = s.object({
  items: s.array(TERMINAL_VIEW_ITEM_SCHEMA, {
    description: 'Managed terminals merged with live three-axis runtime state',
  }),
})

export const MARK_READ_INPUT_SCHEMA = s.object({
  id: s.optional(s.string({ description: 'Terminal ID whose unread attention badge should be cleared' })),
  all: s.optional(s.boolean({ description: 'Set true to clear unread attention on all accessible terminals' })),
})

export const MARK_READ_OUTPUT_SCHEMA = s.object({
  cleared: s.integer({ description: 'Number of terminals whose unread attention flag was cleared' }),
})

// 2. probe_node
export const PROBE_NODE_INPUT_SCHEMA = s.object({
  nodeId: s.string({ description: 'Target compute node ID to probe' }),
  refresh: s.optional(
    s.boolean({ description: 'Force re-running the probe instead of returning cached results' }),
  ),
})

const TERMINAL_BACKEND_SCHEMA = s.enum(['tmux', 'psmux'] as const, {
  description: 'Terminal multiplexer backend used on the target node',
})

const TERMINAL_BACKEND_STATUS_SCHEMA = s.enum(['ready', 'missing', 'incompatible', 'error'] as const, {
  description: 'Availability and compatibility status of the terminal multiplexer backend',
})

const NODE_TMUX_CAPABILITIES_SCHEMA = s.object({
  platform: s.string({ description: 'Target node OS platform identifier' }),
  supported: s.boolean({ description: 'Whether persistent terminals are supported on this platform' }),
  backend: TERMINAL_BACKEND_SCHEMA,
  status: TERMINAL_BACKEND_STATUS_SCHEMA,
  available: s.boolean({
    description: 'Whether the terminal multiplexer backend is installed and meets version requirements',
  }),
  version: s.optional(s.string({ description: 'Detected terminal multiplexer version string' })),
  arch: s.optional(s.string({ description: 'Detected target node CPU architecture (for example x64 or arm64)' })),
  buildCommit: s.optional(s.string({ description: 'Detected backend build commit hash when reported' })),
  buildDate: s.optional(s.string({ description: 'Detected backend build date string when reported' })),
  defaultShell: s.optional(s.string({ description: 'Resolved default shell path on the target node' })),
  managedBinDir: s.optional(s.string({ description: 'Managed plugin binary directory path on the target node' })),
  installHint: s.optional(
    s.string({ description: 'Actionable installation or upgrade hint when the backend is unavailable' }),
  ),
  supportsControlMode: s.boolean({ description: 'Whether control mode is supported by the backend' }),
  supportsExtendedKeys: s.boolean({ description: 'Whether extended-keys option is supported' }),
  supportsAllowPassthrough: s.boolean({ description: 'Whether allow-passthrough option is supported' }),
  supportsSubscription: s.boolean({ description: 'Whether refresh-client -B subscriptions are supported' }),
  supportsPauseAfter: s.boolean({ description: 'Whether pause-after flow control is supported' }),
  supportsSendKeysHexUtf8: s.boolean({
    description: 'Whether send-keys -H handles multi-byte UTF-8 safely',
  }),
  installedBinaries: s.record(s.boolean(), {
    description: 'Map of probed binary names to availability on the target node',
  }),
  probedAt: s.number({ description: 'Probe completion timestamp in epoch milliseconds' }),
  errorCode: s.optional(s.string({ description: 'Diagnostic error code when unsupported or unavailable' })),
  errorMessage: s.optional(
    s.string({ description: 'Human-readable diagnostic message when unsupported or unavailable' }),
  ),
})

const PROBE_PRESET_AVAILABILITY_SCHEMA = s.object({
  id: s.string({ description: 'Preset identifier' }),
  name: s.string({ description: 'Preset display name' }),
  probeBinary: s.optional(s.string({ description: 'Binary checked for availability' })),
  available: s.boolean({ description: 'Whether the preset binary is available on this node' }),
  builtin: s.boolean({ description: 'Whether this is a built-in preset' }),
})

export const PROBE_NODE_OUTPUT_SCHEMA = s.object({
  nodeId: s.string({ description: 'Probed compute node ID' }),
  online: s.boolean({ description: 'Whether the node is currently online' }),
  capabilities: NODE_TMUX_CAPABILITIES_SCHEMA,
  presets: s.array(PROBE_PRESET_AVAILABILITY_SCHEMA, {
    description: 'Preset availability summary for the probed node',
  }),
})

// 3. create
export const CREATE_INPUT_SCHEMA = s.object({
  nodeId: s.string({ description: 'Target compute node ID' }),
  cwd: s.string({ description: 'Absolute working directory path on the target node' }),
  presetId: s.optional(s.string({ description: 'Preset identifier (defaults to shell)' })),
  title: s.optional(s.string({ description: 'Optional display title (1 to 120 characters)' })),
  command: s.optional(
    s.string({
      description: 'Optional command override (disallowed for restricted cwd profiles unless in presets)',
    }),
  ),
  args: s.optional(
    s.array(s.string(), { description: 'Optional command arguments array (passed strictly as argv)' }),
  ),
  env: s.optional(s.record(s.string(), { description: 'Optional custom non-reserved environment variables' })),
  cols: s.optional(
    s.integer({
      minimum: MIN_TERMINAL_COLS,
      maximum: MAX_TERMINAL_COLS,
      description: 'Initial terminal columns',
    }),
  ),
  rows: s.optional(
    s.integer({
      minimum: MIN_TERMINAL_ROWS,
      maximum: MAX_TERMINAL_ROWS,
      description: 'Initial terminal rows',
    }),
  ),
  model: s.optional(
    s.string({ description: 'Optional CLI model identifier injected via the preset modelFlag' }),
  ),
  requestId: s.optional(
    s.string({ description: 'Optional idempotency key to prevent duplicate terminal creation on retry' }),
  ),
  conversationId: s.optional(s.integer({ description: 'Optional associated conversation ID' })),
})

export const CREATE_OUTPUT_SCHEMA = s.object({
  item: TERMINAL_VIEW_ITEM_SCHEMA,
  deduplicated: s.boolean({
    description: 'True when an existing session matching requestId was returned instead of creating a new one',
  }),
})

// 4. read
const READ_SOURCE_SCHEMA = s.enum(['live_tmux', 'cached_tail'] as const, {
  description: 'Authoritative live tmux capture or offline cached ring buffer fallback',
})

export const READ_INPUT_SCHEMA = s.object({
  id: s.string({ description: 'Target terminal ID' }),
  lines: s.optional(
    s.integer({
      minimum: 1,
      maximum: MAX_READ_LINES,
      description: 'Number of lines to return per page (defaults to 120, max 500)',
    }),
  ),
  ansi: s.optional(
    s.boolean({ description: 'Include ANSI escape sequences when reading live tmux scrollback' }),
  ),
  offset: s.optional(
    s.integer({
      minimum: 0,
      maximum: MAX_READ_OFFSET,
      description: 'Number of lines to skip from the bottom for pagination (defaults to 0, max 50000)',
    }),
  ),
  grep: s.optional(
    s.string({
      minLength: 1,
      maxLength: MAX_READ_GREP_LENGTH,
      description: 'Optional literal substring filter (1 to 256 characters, linear search without regex)',
    }),
  ),
  caseSensitive: s.optional(
    s.boolean({ description: 'Use case-sensitive matching for grep (defaults to false)' }),
  ),
  contextLines: s.optional(
    s.integer({
      minimum: 0,
      maximum: MAX_READ_CONTEXT_LINES,
      description: 'Number of surrounding context lines around each grep match (defaults to 2, max 10)',
    }),
  ),
})

export const READ_OUTPUT_SCHEMA = s.object({
  id: s.string({ description: 'Target terminal ID' }),
  content: s.string({ description: 'Captured terminal output content' }),
  lines: s.integer({ description: 'Number of lines returned in this page' }),
  truncated: s.boolean({ description: 'Whether output was truncated or sliced to fit bounds' }),
  source: READ_SOURCE_SCHEMA,
  processState: s.enum(PROCESS_STATE_VALUES, {
    description: 'Current objective process state of the terminal',
  }),
  generation: s.integer({ description: 'Current terminal restart generation' }),
  offset: s.integer({ description: 'Number of lines skipped from the bottom' }),
  totalLines: s.integer({ description: 'Total available lines before pagination' }),
  hasMore: s.boolean({ description: 'Whether earlier lines exist beyond this page' }),
  alternateScreen: s.boolean({
    description: 'Whether the tmux pane is currently using the alternate screen buffer',
  }),
  matchCount: s.optional(s.integer({ description: 'Total number of matching lines when grep is provided' })),
})

// 5. send
const SEND_STEP_SCHEMA = s.object(
  {
    text: s.optional(s.string({ description: 'Literal UTF-8 text to write in this step (max 4096 bytes)' })),
    key: s.optional(
      s.string({
        description: 'Allowlisted named key to press in this step (for example Enter, Escape, Down, BTab)',
      }),
    ),
    delayMs: s.optional(
      s.integer({
        minimum: 0,
        maximum: MAX_STEP_DELAY_MS,
        description: 'Delay in milliseconds for this step (0 to 5000)',
      }),
    ),
  },
  {
    // A step must carry at least one non-empty action: `{}` (or `{ text: '' }` alone) is rejected at the schema boundary.
    anyOf: [
      { required: ['text'], properties: { text: { minLength: 1 } } },
      { required: ['key'] },
      { required: ['delayMs'] },
    ],
  },
)

const BRACKETED_PASTE_SCHEMA = s.union([s.literal('auto'), s.boolean()], {
  description:
    'Bracketed paste wrapping mode: auto wraps multiline text for known TUI or agent sessions, true always wraps, false disables wrapping',
})

const SEND_INPUT_BASE_SCHEMA = s.object({
  id: s.string({ description: 'Target terminal ID' }),
  text: s.optional(s.string({ description: 'Literal UTF-8 text to write to the terminal (max 65536 bytes)' })),
  enter: s.optional(s.boolean({ description: 'Send Enter key after literal text' })),
  keys: s.optional(
    s.array(s.string(), {
      minItems: 1,
      maxItems: MAX_SEND_KEYS,
      description: `Allowlisted named keys to send, at most ${MAX_SEND_KEYS} (for example Enter, Escape, C-c, Up)`,
    }),
  ),
  bracketedPaste: s.optional(BRACKETED_PASTE_SCHEMA),
  enterDelayMs: s.optional(
    s.integer({
      minimum: 0,
      maximum: MAX_ENTER_DELAY_MS,
      description:
        'Delay in milliseconds before sending Enter after text (defaults to 40 for bracketed paste or multiline text, otherwise 0)',
    }),
  ),
  steps: s.optional(
    s.array(SEND_STEP_SCHEMA, {
      minItems: 1,
      maxItems: MAX_SEND_STEPS,
      description: 'Ordered multi-step input sequence (1 to 32 steps, total delay at most 30000 ms)',
    }),
  ),
  requestId: s.optional(
    s.string({ description: 'Optional idempotency key deduplicated in memory for 10 minutes' }),
  ),
  expectedGeneration: s.optional(
    s.integer({ minimum: 1, description: 'Optional CAS guard matching the current terminal generation' }),
  ),
})

export const SEND_INPUT_SCHEMA = SEND_INPUT_BASE_SCHEMA as typeof SEND_INPUT_BASE_SCHEMA & {
  readonly properties: { readonly keys: JsonSchema } & Record<string, JsonSchema>
}

export const SEND_OUTPUT_SCHEMA = s.object({
  id: s.string({ description: 'Target terminal ID' }),
  accepted: s.boolean({ description: 'Whether the input was accepted for delivery' }),
  deduplicated: s.boolean({
    description: 'True when skipped due to matching requestId in LRU cache',
  }),
  generation: s.integer({ description: 'Current terminal restart generation' }),
})

// 6. wait
const WAIT_TARGET_SCHEMA = s.enum(['needs_attention', 'idle_hint', 'exited', 'offline'] as const)
const WAIT_MATCHED_TARGET_SCHEMA = s.enum(
  ['needs_attention', 'idle_hint', 'exited', 'offline', 'match_text'] as const,
  { description: 'Target condition that satisfied the wait when status is matched' },
)
const WAIT_STATUS_SCHEMA = s.enum(['matched', 'timeout', 'cancelled'] as const, {
  description: 'Outcome of the wait call',
})

export const WAIT_INPUT_SCHEMA = s.object({
  id: s.string({ description: 'Target terminal ID' }),
  targets: s.optional(
    s.array(WAIT_TARGET_SCHEMA, {
      description:
        'Target states to wait for (defaults to needs_attention, idle_hint, exited, offline; or exited, offline when matchText is provided)',
    }),
  ),
  timeoutMs: s.optional(
    s.integer({
      minimum: 100,
      maximum: MAX_WAIT_TIMEOUT_MS,
      description: 'Wait timeout in milliseconds (defaults to 60000, max 300000)',
    }),
  ),
  includeTailLines: s.optional(
    s.integer({
      minimum: 0,
      maximum: 100,
      description: 'Optional number of tail lines to include in the wait response',
    }),
  ),
  matchText: s.optional(
    s.string({
      minLength: 1,
      maxLength: MAX_WAIT_MATCH_TEXT_LENGTH,
      description:
        'Optional literal substring to wait for in terminal output (1 to 256 characters, linear search without regex)',
    }),
  ),
  matchCaseSensitive: s.optional(
    s.boolean({ description: 'Use case-sensitive matching for matchText (defaults to false)' }),
  ),
})

export const WAIT_OUTPUT_SCHEMA = s.object({
  id: s.string({ description: 'Target terminal ID' }),
  status: WAIT_STATUS_SCHEMA,
  matchedTarget: s.optional(WAIT_MATCHED_TARGET_SCHEMA),
  matchedLine: s.optional(
    s.string({ description: 'Sanitized snippet of the line that matched matchText (at most 240 characters)' }),
  ),
  processState: s.enum(PROCESS_STATE_VALUES, { description: 'Current objective process state' }),
  agentSignal: AGENT_SIGNAL_SCHEMA,
  generation: s.integer({ description: 'Current terminal restart generation' }),
  tail: s.optional(s.string({ description: 'Optional recent stripped terminal output tail' })),
})

// 7. restart
export const RESTART_INPUT_SCHEMA = s.object({
  id: s.string({ description: 'Target terminal ID to restart' }),
  expectedGeneration: s.optional(
    s.integer({
      minimum: 1,
      description: 'Optional CAS guard rejecting concurrent restarts on generation mismatch',
    }),
  ),
})

export const RESTART_OUTPUT_SCHEMA = s.object({
  item: TERMINAL_VIEW_ITEM_SCHEMA,
})

// 8. rename
export const RENAME_INPUT_SCHEMA = s.object({
  id: s.string({ description: 'Target terminal ID' }),
  title: s.string({ description: 'New display title (1 to 120 printable characters)' }),
})

export const RENAME_OUTPUT_SCHEMA = s.object({
  item: TERMINAL_VIEW_ITEM_SCHEMA,
})

// 9. close
export const CLOSE_INPUT_SCHEMA = s.object({
  id: s.string({ description: 'Target terminal ID to close and destroy' }),
})

export const CLOSE_OUTPUT_SCHEMA = s.object({
  id: s.string({ description: 'Closed terminal ID' }),
  closed: s.boolean({
    description:
      'True when the terminal was closed or kept as a closing tombstone for remote cleanup retry',
  }),
  tombstoned: s.boolean({
    description:
      'True when remote cleanup could not be confirmed (node offline or kill-session failed); the terminal is kept as a closing tombstone and reconcile retries the cleanup',
  }),
})

// 10. presets_list
export const PRESETS_LIST_INPUT_SCHEMA = SCHEMA_PRIMITIVES.emptyObject

export const PRESETS_LIST_OUTPUT_SCHEMA = s.object({
  items: s.array(TERMINAL_PRESET_SCHEMA, {
    description: 'Effective built-in and custom terminal presets',
  }),
})

// 11. preset_save
export const PRESET_SAVE_INPUT_SCHEMA = asObjectSchema(
  s.object({
    id: s.string({ description: 'Preset identifier (letters, digits, hyphens, underscores)' }),
    name: s.string({ description: 'Human-readable preset display name' }),
    icon: s.optional(s.string({ description: 'Optional HelmxIcon name' })),
    command: s.optional(
      s.string({
        description:
          'Executable command; stored privately and never echoed back. Omitted keeps the existing command of an existing preset (new presets default to the login shell)',
      }),
    ),
    args: s.optional(
      s.array(s.string({ maxLength: MAX_ARG_LENGTH }), {
        maxItems: MAX_ARGS_COUNT,
        description:
          'Strict argv argument list; stored privately. Omitted keeps the existing arguments of an existing preset',
      }),
    ),
    env: s.optional(
      s.record(s.string(), {
        description:
          'Custom non-reserved environment variables; stored privately and never echoed back. Omitted keeps the existing launch configuration of an existing preset',
      }),
    ),
    probeBinary: s.optional(s.string({ description: 'Optional binary name probed via command -v' })),
    statusStrategy: s.optional(
      s.enum(STATUS_STRATEGY_VALUES, { description: 'Signal observation strategy for the preset' }),
    ),
    blockedPatterns: s.optional(
      s.array(s.string(), {
        description: 'Additional prompt substrings indicating blocked waiting for approval',
      }),
    ),
    workingPatterns: s.optional(
      s.array(s.string(), {
        description: 'Additional bottom-pane substrings indicating active work (3..120 printable chars)',
      }),
    ),
    modelFlag: s.optional(
      s.string({ description: 'Optional CLI flag used to pass a model identifier (for example --model)' }),
    ),
    defaultModel: s.optional(s.string({ description: 'Optional default CLI model identifier for this preset' })),
    models: s.optional(
      s.array(
        s.object({
          id: s.string({ description: 'CLI model identifier' }),
          label: s.string({ description: 'Human-readable model label' }),
        }),
        { description: 'Optional static model options for this preset' },
      ),
    ),
  }),
)

export const PRESET_SAVE_OUTPUT_SCHEMA = s.object({
  item: TERMINAL_PRESET_SCHEMA,
})

// 12. preset_delete
export const PRESET_DELETE_INPUT_SCHEMA = s.object({
  id: s.string({ description: 'Custom preset ID to delete or overridden built-in preset ID to reset' }),
})

export const PRESET_DELETE_OUTPUT_SCHEMA = s.object({
  id: s.string({ description: 'Target preset ID' }),
  deleted: s.boolean({ description: 'True when a custom preset or override was removed' }),
  resetToBuiltin: s.boolean({
    description: 'True when an overridden built-in preset was restored to defaults',
  }),
})

// 13. complete_terminals
const COMPLETION_ITEM_SCHEMA = s.object({
  id: s.string({ description: 'Terminal ID' }),
  label: s.string({ description: 'Primary completion display label' }),
  insertText: s.string({
    description: 'Text inserted into composer (empty when staging a structured context reference)',
  }),
  hint: s.string({ description: 'Secondary completion detail text' }),
  icon: s.string({ description: 'HelmxIcon name for the completion entry' }),
  reference: s.object({
    provider: s.literal(TERMINAL_PLUGIN_ID, { description: 'Origin plugin ID' }),
    id: s.string({ description: 'Referenced terminal ID' }),
    label: s.string({ description: 'Reference display label' }),
    hint: s.string({ description: 'Reference detail hint' }),
    icon: s.string({ description: 'HelmxIcon name for the staged capsule' }),
    target: s.string({ description: 'Deep-link navigation target for the terminal' }),
  }),
})

export const COMPLETE_TERMINALS_INPUT_SCHEMA = s.object({
  query: s.optional(s.string({ description: 'Optional filter text for matching terminals' })),
  limit: s.optional(
    s.integer({ minimum: 1, maximum: 50, description: 'Maximum candidate count (defaults to 20)' }),
  ),
  nodeId: s.optional(s.string({ description: 'Optional compute node filter' })),
  conversationId: s.optional(
    s.integer({ description: 'Optional conversation context ID passed by composer completion' }),
  ),
})

export const COMPLETE_TERMINALS_OUTPUT_SCHEMA = s.object({
  items: s.array(COMPLETION_ITEM_SCHEMA, {
    description: 'Structured completion candidates for @ context references',
  }),
})

// 14. preset_models
export const PRESET_MODELS_INPUT_SCHEMA = s.object({
  presetId: s.string({ description: 'Target terminal preset identifier' }),
  nodeId: s.optional(
    s.string({ description: 'Optional compute node ID for live CLI model probing (defaults to local)' }),
  ),
  refresh: s.optional(
    s.boolean({ description: 'Bypass the 5-minute TTL cache and re-probe live CLI models' }),
  ),
})

export const PRESET_MODELS_OUTPUT_SCHEMA = s.object({
  presetId: s.string({ description: 'Resolved terminal preset identifier' }),
  supported: s.boolean({ description: 'Whether this preset supports model selection via modelFlag' }),
  modelFlag: s.optional(s.string({ description: 'CLI flag name used to inject the selected model' })),
  defaultModel: s.optional(s.string({ description: 'Suggested default model identifier' })),
  probed: s.boolean({ description: 'True when live CLI model discovery succeeded' }),
  probeReason: s.optional(
    s.string({ description: 'Diagnostic reason when live CLI probing was skipped or failed' }),
  ),
  items: s.array(PRESET_MODEL_ITEM_SCHEMA, {
    description: 'Merged deduplicated model options available for the preset',
  }),
})

// 15. list_workspace_files
const WORKSPACE_FILE_ITEM_SCHEMA = s.object({
  path: s.string({ description: 'Normalized POSIX relative path inside the terminal working directory' }),
  name: s.string({ description: 'File basename' }),
  dir: s.string({ description: 'Parent directory relative path (empty for root files)' }),
  icon: s.string({ description: 'HelmxIcon name for the file entry' }),
})

export const LIST_WORKSPACE_FILES_INPUT_SCHEMA = s.object({
  id: s.string({ description: 'Target terminal ID whose working directory is scanned' }),
  query: s.optional(
    s.string({ description: 'Optional space-tokenized filter matched against file names and paths' }),
  ),
  limit: s.optional(
    s.integer({
      minimum: 1,
      maximum: 50,
      description: 'Maximum number of matching files to return (defaults to 20, max 50)',
    }),
  ),
})

export const LIST_WORKSPACE_FILES_OUTPUT_SCHEMA = s.object({
  items: s.array(WORKSPACE_FILE_ITEM_SCHEMA, {
    description: 'Ranked workspace file suggestions for SendBox @ autocomplete',
  }),
})

// 16 & 17. preferences_get / preferences_save
const KEYBINDING_STEP_KIND_SCHEMA = s.enum(['key', 'text', 'delay', 'raw'] as const, {
  description: 'Step execution kind (allowlisted named key, literal text, delay, or raw sequence)',
})

const KEYBINDING_STEP_INPUT_SCHEMA = s.object({
  kind: KEYBINDING_STEP_KIND_SCHEMA,
  value: s.optional(
    s.string({
      description: 'Named key, text payload, or raw sequence (optional for delay steps when delayMs is provided)',
    }),
  ),
  delayMs: s.optional(
    s.integer({
      minimum: 0,
      maximum: MAX_STEP_DELAY_MS,
      description: 'Delay duration in milliseconds (0 to 5000)',
    }),
  ),
})

const KEYBINDING_STEP_SCHEMA = s.object({
  kind: KEYBINDING_STEP_KIND_SCHEMA,
  value: s.string({
    description: 'Named key, text payload, raw sequence, or normalized delay milliseconds string',
  }),
  delayMs: s.optional(
    s.integer({
      minimum: 0,
      maximum: MAX_STEP_DELAY_MS,
      description: 'Delay duration in milliseconds (0 to 5000)',
    }),
  ),
})

const KEYBINDING_TARGET_SCHEMA = s.enum(['terminal', 'sendbox'] as const, {
  description:
    'Execution target: terminal sends directly to PTY, sendbox inserts text into SendBox for editing',
})

const makeKeybindingSchema = <S extends typeof KEYBINDING_STEP_INPUT_SCHEMA | typeof KEYBINDING_STEP_SCHEMA>(
  stepSchema: S,
) =>
  s.object({
    id: s.string({ description: 'Unique keybinding identifier' }),
    label: s.string({ description: 'Short display label for the keycap or shortcut button' }),
    icon: s.optional(s.string({ description: 'Optional HelmxIcon name displayed beside the shortcut label' })),
    steps: s.array(stepSchema, {
      minItems: 1,
      maxItems: MAX_KEYBINDING_STEPS,
      description: 'Ordered macro execution steps',
    }),
    showInDesktop: s.optional(
      s.boolean({ description: 'Whether this shortcut is displayed in the desktop shortcut popover' }),
    ),
    processes: s.optional(
      s.array(s.string(), {
        maxItems: 16,
        description:
          'Optional normalized process names or preset IDs where this shortcut applies (empty or omitted means common across all processes)',
      }),
    ),
    target: s.optional(KEYBINDING_TARGET_SCHEMA),
    builtin: s.optional(s.boolean({ description: 'Whether this shortcut originated from built-in defaults' })),
  })

const KEYBINDING_INPUT_SCHEMA = makeKeybindingSchema(KEYBINDING_STEP_INPUT_SCHEMA)
const KEYBINDING_SCHEMA = makeKeybindingSchema(KEYBINDING_STEP_SCHEMA)

export const PREFERENCES_GET_INPUT_SCHEMA = SCHEMA_PRIMITIVES.emptyObject

export const PREFERENCES_SAVE_INPUT_SCHEMA = asObjectSchema(
  s.object({
    keybindings: s.optional(
      s.array(KEYBINDING_INPUT_SCHEMA, {
        maxItems: MAX_KEYBINDINGS,
        description:
          'Full replacement list of server-synced terminal macro keybindings (mutually exclusive with upsertKeybindings and removeKeybindingIds)',
      }),
    ),
    upsertKeybindings: s.optional(
      s.array(KEYBINDING_INPUT_SCHEMA, {
        maxItems: MAX_KEYBINDINGS,
        description:
          'Incrementally insert or update keybindings by id without overwriting unrelated shortcuts (mutually exclusive with keybindings)',
      }),
    ),
    removeKeybindingIds: s.optional(
      s.array(s.string(), {
        maxItems: MAX_KEYBINDINGS,
        description:
          'Keybinding IDs to remove incrementally; also prunes matching kb:<id> entries from mobileToolbarIds unless mobileToolbarIds is explicitly provided (mutually exclusive with keybindings)',
      }),
    ),
    mobileToolbarIds: s.optional(
      s.array(s.string(), {
        maxItems: MAX_MOBILE_TOOLBAR_IDS,
        description: 'Ordered mobile toolbar button and custom macro IDs (for example esc or kb:kb-shift-tab)',
      }),
    ),
  }),
)

export const PREFERENCES_OUTPUT_SCHEMA = s.object({
  keybindings: s.array(KEYBINDING_SCHEMA, {
    description: 'Server-synced terminal macro keybindings',
  }),
  mobileToolbarIds: s.array(s.string(), {
    description: 'Ordered mobile toolbar button and custom macro IDs',
  }),
  updatedAt: s.number({ description: 'Last update timestamp in epoch milliseconds' }),
})

// 18. clear
export const CLEAR_INPUT_SCHEMA = s.object({
  id: s.string({ description: 'Target terminal ID to clear screen and scrollback history' }),
})

export const CLEAR_OUTPUT_SCHEMA = s.object({
  id: s.string({ description: 'Cleared terminal ID' }),
  clearedHistory: s.boolean({
    description: 'Whether tmux scrollback history was cleared (false when alternate screen is active)',
  }),
  alternateScreen: s.boolean({
    description: 'Whether the pane was in alternate screen mode (only redrawn without wiping history)',
  }),
})

// 19. prune_exited
export const PRUNE_EXITED_INPUT_SCHEMA = s.object({
  nodeId: s.optional(
    s.string({
      description: 'Optional compute node ID filter so only exited terminals on that node are pruned',
    }),
  ),
  onlyClean: s.optional(
    s.boolean({
      description: 'When true, only close exited terminals with exitCode === 0 (preserving non-zero crash logs)',
    }),
  ),
})

export const PRUNE_EXITED_OUTPUT_SCHEMA = s.object({
  closedIds: s.array(s.string(), {
    description: 'IDs of exited terminals closed and destroyed immediately',
  }),
  tombstonedIds: s.array(s.string(), {
    description: 'IDs of exited terminals on offline nodes marked as closing tombstones',
  }),
  skippedCount: s.integer({
    minimum: 0,
    description: 'Count of non-exited or filtered-out terminals left untouched',
  }),
})

// 20. duplicate
export const DUPLICATE_INPUT_SCHEMA = s.object({
  id: s.string({ description: 'Source terminal ID to duplicate' }),
  title: s.optional(
    s.string({ description: 'Optional display title for the duplicated terminal (1 to 120 characters)' }),
  ),
  cols: s.optional(
    s.integer({
      minimum: MIN_TERMINAL_COLS,
      maximum: MAX_TERMINAL_COLS,
      description: 'Optional initial terminal columns override',
    }),
  ),
  rows: s.optional(
    s.integer({
      minimum: MIN_TERMINAL_ROWS,
      maximum: MAX_TERMINAL_ROWS,
      description: 'Optional initial terminal rows override',
    }),
  ),
  requestId: s.optional(
    s.string({ description: 'Optional idempotency key to prevent duplicate creation on retry' }),
  ),
})

export const DUPLICATE_OUTPUT_SCHEMA = CREATE_OUTPUT_SCHEMA

// 21. recent_workspaces
const RECENT_WORKSPACE_SOURCE_SCHEMA = s.enum(['terminal', 'profile'] as const, {
  description: 'Origin where this workspace directory was discovered',
})

const RECENT_WORKSPACE_ITEM_SCHEMA = s.object({
  nodeId: s.string({ description: 'Compute node ID of the workspace' }),
  cwd: s.string({ description: 'Working directory path on the compute node' }),
  folder: s.string({ description: 'Directory basename label for quick display' }),
  sources: s.array(RECENT_WORKSPACE_SOURCE_SCHEMA, {
    description: 'Origins where this workspace was discovered',
  }),
  lastUsedAt: s.number({ description: 'Most recent observed activity timestamp in epoch milliseconds' }),
  activeTerminalCount: s.integer({
    minimum: 0,
    description: 'Number of currently open terminals in this workspace',
  }),
})

export const RECENT_WORKSPACES_INPUT_SCHEMA = s.object({
  nodeId: s.optional(s.string({ description: 'Optional compute node ID filter' })),
  limit: s.optional(
    s.integer({
      minimum: 1,
      maximum: 50,
      description: 'Maximum workspace items to return (defaults to 20, max 50)',
    }),
  ),
})

export const RECENT_WORKSPACES_OUTPUT_SCHEMA = s.object({
  items: s.array(RECENT_WORKSPACE_ITEM_SCHEMA, {
    description: 'Deduplicated workspace directories discovered across active terminals and agent profiles',
  }),
})

// ---------------------------------------------------------------------------
// Core domain types (inferred from schemas where applicable)
// ---------------------------------------------------------------------------

export interface TerminalIdentityDoc {
  ownerId: string
  createdAt: number
}

export type TerminalDesiredState = Infer<typeof DESIRED_STATE_SCHEMA>
export type TerminalProcessState = (typeof PROCESS_STATE_VALUES)[number]
export type TerminalAgentSignalKind = Infer<typeof AGENT_SIGNAL_KIND_SCHEMA>
export type TerminalAgentSignalSource = Infer<typeof AGENT_SIGNAL_SOURCE_SCHEMA>
export type TerminalAgentSignalConfidence = Infer<typeof AGENT_SIGNAL_CONFIDENCE_SCHEMA>
export type TerminalAgentSignal = Infer<typeof AGENT_SIGNAL_SCHEMA>
export type TerminalStatusStrategy = (typeof STATUS_STRATEGY_VALUES)[number]
export type TerminalPresetModelOption = Infer<typeof PRESET_MODEL_OPTION_SCHEMA>
export type TerminalPresetModelItem = Infer<typeof PRESET_MODEL_ITEM_SCHEMA>
export type TerminalPresetModelsResult = Infer<typeof PRESET_MODELS_OUTPUT_SCHEMA>

/**
 * Launch configuration (command / args / env) for a session or preset. Never projected into public
 * docs or action DTOs: it may carry credentials passed via `env`, so it is persisted only in the
 * private `launch` doc (`TERMINAL_LAUNCH_DOC`, `public: false`).
 */
export interface TerminalLaunchConfig {
  command?: string
  args?: string[]
  env?: Record<string, string>
}

export interface TerminalLaunchDoc {
  sessions: Record<string, TerminalLaunchConfig>
  presets: Record<string, TerminalLaunchConfig>
}

/** Public preset projection: everything except the sensitive launch configuration. */
export type TerminalPublicPreset = Infer<typeof TERMINAL_PRESET_SCHEMA>

/** Effective (internal) preset: public metadata merged with its private launch configuration. */
export type TerminalPreset = TerminalPublicPreset & TerminalLaunchConfig

export interface TerminalPresetsDoc {
  items: TerminalPublicPreset[]
  hiddenBuiltinIds?: string[]
}

/**
 * Public session record (persisted in the public `sessions` doc and returned by
 * `list`/`create`/`restart`/`rename`). Never carries launch configuration; build it via
 * `toPublicSession` so unknown or legacy keys cannot sneak into the doc or a DTO.
 */
export type TerminalSession = Infer<typeof TERMINAL_SESSION_SCHEMA>
export type TerminalViewItem = Infer<typeof TERMINAL_VIEW_ITEM_SCHEMA>
export type TerminalWorkspaceFileItem = Infer<typeof WORKSPACE_FILE_ITEM_SCHEMA>
export type TerminalKeybindingStepKind = Infer<typeof KEYBINDING_STEP_KIND_SCHEMA>
export type TerminalKeybindingStepInput = Infer<typeof KEYBINDING_STEP_INPUT_SCHEMA>
export type TerminalKeybindingStep = Infer<typeof KEYBINDING_STEP_SCHEMA>
export type TerminalKeybindingTarget = Infer<typeof KEYBINDING_TARGET_SCHEMA>
export type TerminalKeybindingInput = Infer<typeof KEYBINDING_INPUT_SCHEMA>
export type TerminalKeybinding = Infer<typeof KEYBINDING_SCHEMA>
export type TerminalPreferencesDoc = Infer<typeof PREFERENCES_OUTPUT_SCHEMA>
export type NodeTmuxCapabilities = Infer<typeof NODE_TMUX_CAPABILITIES_SCHEMA>
export type TerminalProbePresetAvailability = Infer<typeof PROBE_PRESET_AVAILABILITY_SCHEMA>
export type TerminalProbeNodeResult = Infer<typeof PROBE_NODE_OUTPUT_SCHEMA>
export type TerminalReadSource = Infer<typeof READ_SOURCE_SCHEMA>
export type TerminalReadResult = Infer<typeof READ_OUTPUT_SCHEMA>
export type TerminalBracketedPasteMode = Infer<typeof BRACKETED_PASTE_SCHEMA>
export type TerminalSendStep = Infer<typeof SEND_STEP_SCHEMA>
export type TerminalWaitTarget = Infer<typeof WAIT_TARGET_SCHEMA>
export type TerminalWaitMatchedTarget = Infer<typeof WAIT_MATCHED_TARGET_SCHEMA>
export type TerminalWaitStatus = Infer<typeof WAIT_STATUS_SCHEMA>
export type TerminalWaitResult = Infer<typeof WAIT_OUTPUT_SCHEMA>
export type TerminalCompletionItem = Infer<typeof COMPLETION_ITEM_SCHEMA>
export type TerminalClearResult = Infer<typeof CLEAR_OUTPUT_SCHEMA>
export type TerminalPruneExitedResult = Infer<typeof PRUNE_EXITED_OUTPUT_SCHEMA>
export type TerminalRecentWorkspaceSource = Infer<typeof RECENT_WORKSPACE_SOURCE_SCHEMA>
export type TerminalRecentWorkspaceItem = Infer<typeof RECENT_WORKSPACE_ITEM_SCHEMA>
export type TerminalRecentWorkspacesResult = Infer<typeof RECENT_WORKSPACES_OUTPUT_SCHEMA>

export type CreateTerminalInput = Infer<typeof CREATE_INPUT_SCHEMA>
export type DuplicateTerminalInput = Infer<typeof DUPLICATE_INPUT_SCHEMA>
export type ReadTerminalInput = Infer<typeof READ_INPUT_SCHEMA>
export type SendTerminalInput = Infer<typeof SEND_INPUT_SCHEMA>
export type WaitTerminalInput = Infer<typeof WAIT_INPUT_SCHEMA>
export type PresetSaveInput = Infer<typeof PRESET_SAVE_INPUT_SCHEMA>
export type TerminalPreferencesSaveInput = Infer<typeof PREFERENCES_SAVE_INPUT_SCHEMA>

export const DEFAULT_TERMINAL_KEYBINDINGS: readonly TerminalKeybinding[] = Object.freeze([
  Object.freeze({
    id: 'kb-shift-tab',
    label: 'Shift+Tab',
    icon: 'zap',
    steps: [{ kind: 'key' as const, value: 'BTab' }],
    showInDesktop: true,
    builtin: true,
  }),
  Object.freeze({
    id: 'kb-yes-enter',
    label: 'y+↵',
    icon: 'check',
    steps: [
      { kind: 'text' as const, value: 'y' },
      { kind: 'delay' as const, value: '', delayMs: 40 },
      { kind: 'key' as const, value: 'Enter' },
    ],
    showInDesktop: true,
    builtin: true,
  }),
  Object.freeze({
    id: 'kb-down-enter',
    label: '↓+↵',
    icon: 'arrow-down',
    steps: [
      { kind: 'key' as const, value: 'Down' },
      { kind: 'delay' as const, value: '', delayMs: 40 },
      { kind: 'key' as const, value: 'Enter' },
    ],
    showInDesktop: true,
    builtin: true,
  }),
  Object.freeze({
    id: 'kb-esc',
    label: 'Esc',
    icon: 'shield',
    steps: [{ kind: 'key' as const, value: 'Escape' }],
    showInDesktop: true,
    builtin: true,
  }),
  Object.freeze({
    id: 'kb-compact',
    label: '/compact',
    icon: 'sparkles',
    steps: [
      { kind: 'text' as const, value: '/compact' },
      { kind: 'delay' as const, value: '', delayMs: 40 },
      { kind: 'key' as const, value: 'Enter' },
    ],
    showInDesktop: true,
    builtin: true,
  }),
  Object.freeze({
    id: 'kb-enter',
    label: 'Enter',
    icon: 'corner-down-right',
    steps: [{ kind: 'key' as const, value: 'Enter' }],
    showInDesktop: false,
    builtin: true,
  }),
])

export const DEFAULT_MOBILE_TOOLBAR_IDS: readonly string[] = Object.freeze([
  'shortcuts',
  'sendbox',
  'esc',
  'tab',
  'ctrl',
  'alt',
  'shift',
  'arrow-left',
  'arrow-down',
  'arrow-up',
  'arrow-right',
  'enter',
  'shift-tab',
  'ctrl-c',
])

export const DEFAULT_TERMINAL_PREFERENCES_DOC: TerminalPreferencesDoc = {
  keybindings: DEFAULT_TERMINAL_KEYBINDINGS.map((kb) => ({
    ...kb,
    steps: kb.steps.map((step) => ({ ...step })),
  })),
  mobileToolbarIds: [...DEFAULT_MOBILE_TOOLBAR_IDS],
  updatedAt: 0,
}

export interface TerminalSessionsDoc {
  items: TerminalSession[]
}

/**
 * Canonical public projection of a session record: the single source of truth for which fields may
 * exist in the public `sessions` doc and in every DTO built from it. Launch configuration
 * (`command` / `args` / `env`) lives ONLY in the private `launch` doc; a record that still carries
 * it (or any other unknown key) is reduced to this contract instead of being spread through.
 */
export function toPublicSession(session: TerminalSession): TerminalSession {
  return {
    id: session.id,
    nodeId: session.nodeId,
    cwd: session.cwd,
    title: session.title,
    presetId: session.presetId,
    tmuxSessionName: session.tmuxSessionName,
    ownerId: session.ownerId,
    generation: session.generation,
    ...(session.requestId !== undefined ? { requestId: session.requestId } : {}),
    ...(session.conversationId !== undefined ? { conversationId: session.conversationId } : {}),
    createdAt: session.createdAt,
    desiredState: session.desiredState,
    ...(session.model !== undefined ? { model: session.model } : {}),
  }
}

/**
 * Lightweight per-terminal discrete state published inside `summary` doc.
 * Strictly discrete fields — NEVER millisecond timestamps, byte rates, or
 * high-frequency telemetry. Implements `WorkspaceTabStatusItem` so host
 * workspace tabs project live status lights directly from SSE `pluginDocs`.
 */
export interface TerminalSummaryEntry extends WorkspaceTabStatusItem {
  id: string
  title?: string
  subtitle?: string
  processState: TerminalProcessState
  signalKind: TerminalAgentSignalKind
  unreadAttention: boolean
  attachedClients: number
  statusTone: WorkspaceTabStatusTone | null
  statusLabel?: LocalizedText
}

export type TerminalAttentionTone = 'error' | 'warn' | 'ok' | 'accent' | 'neutral'

/**
 * Low-frequency global public doc driving Activity Rail badge, workspace tab
 * status lights, and sidebar live state.
 */
export interface TerminalSummaryDoc {
  attentionCount: number
  attentionTone: TerminalAttentionTone
  hasWorking: boolean
  terminals: TerminalSummaryEntry[]
}

export type TerminalDetailedRuntime = Omit<
  TerminalViewItem,
  Exclude<keyof TerminalSession, 'id'> | 'nodeOnline'
>

// ---------------------------------------------------------------------------
// Interactive WebSocket channel protocol (`builtin:terminal` / `attach`)
// ---------------------------------------------------------------------------

export interface TerminalChannelGrantedScope {
  terminalId: string
  cols?: number
  rows?: number
}

export type TerminalWsStatusPhase = 'reconnecting' | 'hydrating' | 'ready' | 'error'

/** Server -> Browser JSON control frames (binary frames carry raw terminal UTF-8/ANSI bytes). */
export type TerminalServerControlMessage =
  | {
      type: 'reset'
      seq: number
      cols: number
      rows: number
      alternateOn: boolean
      cursorX: number
      cursorY: number
      cursorVisible: boolean
    }
  | {
      type: 'status'
      phase: TerminalWsStatusPhase
      reason?: string
      message?: string
    }
  | {
      type: 'runtime'
      detail: TerminalDetailedRuntime
    }
  | {
      type: 'seq'
      seq: number
      sync?: boolean
    }
  | {
      type: 'desynced'
      reason: string
      seq: number
    }
  | {
      type: 'pong'
    }

/** Browser -> Server JSON control frames (binary frames are treated as raw input bytes). */
export type TerminalClientControlMessage =
  | { type: 'data'; data: string }
  | { type: 'keys'; keys: string[] }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'focus'; focused: boolean }
  | { type: 'redraw' }
  | { type: 'resync' }
  | { type: 'reconnect' }
  | { type: 'ping' }
