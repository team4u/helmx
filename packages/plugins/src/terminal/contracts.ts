/**
 * Shared backend contracts, constants, domain types, WebSocket protocol frames,
 * and JSON Schemas for `builtin:terminal`.
 *
 * Notice: all JSON Schema `description` fields are kept in plain English
 * to satisfy `plugin-display-metadata.test.ts` execution-copy invariants.
 */

export const TERMINAL_PLUGIN_ID = 'builtin:terminal' as const
export const TERMINAL_SCREEN_ID = 'workspace' as const
export const TERMINAL_PANEL_ID = 'terminal' as const
export const TERMINAL_CHANNEL_ID = 'attach' as const
export const TERMINAL_SKILL_ID = 'terminal' as const

export const TERMINAL_IDENTITY_DOC = 'identity' as const
export const TERMINAL_SESSIONS_DOC = 'sessions' as const
export const TERMINAL_PRESETS_DOC = 'presets' as const
export const TERMINAL_SUMMARY_DOC = 'summary' as const

export const MAX_TERMINALS = 100
export const MAX_PRESETS = 50
export const MAX_SEND_TEXT_BYTES = 65_536
export const MAX_READ_LINES = 500
export const DEFAULT_READ_LINES = 120
export const DEFAULT_WAIT_TIMEOUT_MS = 60_000
export const MAX_WAIT_TIMEOUT_MS = 300_000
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
export const MAX_CLIENT_BUFFERED_BYTES = 512 * 1024
export const RESIZE_DEBOUNCE_MS = 80
export const STATE_DEBOUNCE_MS = 400
export const SILENCE_HEURISTIC_MS = 3_000
export const SEND_DEDUP_TTL_MS = 10 * 60 * 1000
export const SEND_DEDUP_MAX_ENTRIES = 200
export const ACTIVE_INTERACTION_BUSY_WINDOW_MS = 30_000
export const DEFAULT_TERMINAL_COLS = 120
export const DEFAULT_TERMINAL_ROWS = 32
export const MIN_TERMINAL_COLS = 10
export const MAX_TERMINAL_COLS = 500
export const MIN_TERMINAL_ROWS = 4
export const MAX_TERMINAL_ROWS = 200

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
// Core domain types
// ---------------------------------------------------------------------------

export interface TerminalIdentityDoc {
  ownerId: string
  createdAt: number
}

export type TerminalDesiredState = 'open' | 'closing'

export type TerminalProcessState = 'starting' | 'running' | 'exited' | 'offline' | 'error'

export type TerminalAgentSignalKind = 'unknown' | 'working' | 'needs_attention' | 'idle_hint'

export type TerminalAgentSignalSource =
  | 'none'
  | 'hook'
  | 'osc_bell'
  | 'tmux_meta'
  | 'output_heuristic'

export type TerminalAgentSignalConfidence = 'high' | 'medium' | 'low'

export interface TerminalAgentSignal {
  kind: TerminalAgentSignalKind
  source: TerminalAgentSignalSource
  confidence: TerminalAgentSignalConfidence
  summary?: string
  updatedAt: number
}

export type TerminalStatusStrategy = 'shell' | 'agent-hook' | 'agent-heuristic'

export interface TerminalPreset {
  id: string
  name: string
  icon?: string
  command?: string
  args?: string[]
  env?: Record<string, string>
  probeBinary?: string
  statusStrategy?: TerminalStatusStrategy
  blockedPatterns?: string[]
  builtin?: boolean
}

export interface TerminalPresetsDoc {
  items: TerminalPreset[]
  hiddenBuiltinIds?: string[]
}

export interface TerminalSession {
  id: string
  nodeId: string
  cwd: string
  title: string
  presetId: string
  tmuxSessionName: string
  ownerId: string
  generation: number
  requestId?: string
  conversationId?: number
  createdAt: number
  desiredState: TerminalDesiredState
  /** Resolved launch command persisted so `restart` can respawn the same program. */
  command?: string
  args?: string[]
  env?: Record<string, string>
}

export interface TerminalSessionsDoc {
  items: TerminalSession[]
}

/**
 * Lightweight per-terminal discrete state published inside `summary` doc.
 * Strictly 5 discrete fields — NEVER millisecond timestamps, byte rates, or
 * high-frequency telemetry.
 */
export interface TerminalSummaryEntry {
  id: string
  processState: TerminalProcessState
  signalKind: TerminalAgentSignalKind
  unreadAttention: boolean
  attachedClients: number
}

export type TerminalAttentionTone = 'warn' | 'ok' | 'accent' | 'neutral'

/**
 * Low-frequency global public doc driving Activity Rail badge & sidebar state.
 * Contains ONLY 3 badge scalars + 5 discrete fields per terminal.
 */
export interface TerminalSummaryDoc {
  attentionCount: number
  attentionTone: TerminalAttentionTone
  hasWorking: boolean
  terminals: TerminalSummaryEntry[]
}

export interface NodeTmuxCapabilities {
  platform: string
  supported: boolean
  tmuxAvailable: boolean
  tmuxVersion?: string
  supportsControlMode: boolean
  supportsExtendedKeys: boolean
  supportsAllowPassthrough: boolean
  supportsSubscription: boolean
  supportsPauseAfter: boolean
  supportsSendKeysHexUtf8: boolean
  installedBinaries: Record<string, boolean>
  probedAt: number
  errorCode?: string
  errorMessage?: string
}

export interface TerminalDetailedRuntime {
  id: string
  processState: TerminalProcessState
  agentSignal: TerminalAgentSignal
  unreadAttention: boolean
  attachedClients: number
  foregroundCommand?: string
  paneTitle?: string
  cols: number
  rows: number
  exitCode?: number | null
  lastActivityAt?: number
  errorMessage?: string
}

export interface TerminalViewItem extends TerminalSession {
  processState: TerminalProcessState
  agentSignal: TerminalAgentSignal
  unreadAttention: boolean
  attachedClients: number
  foregroundCommand?: string
  paneTitle?: string
  cols: number
  rows: number
  exitCode?: number | null
  lastActivityAt?: number
  errorMessage?: string
  nodeOnline: boolean
}

export type TerminalReadSource = 'live_tmux' | 'cached_tail'

export interface TerminalReadResult {
  id: string
  content: string
  lines: number
  truncated: boolean
  source: TerminalReadSource
  processState: TerminalProcessState
  generation: number
}

export type TerminalWaitTarget = 'needs_attention' | 'idle_hint' | 'exited' | 'offline'

export type TerminalWaitStatus = 'matched' | 'timeout' | 'cancelled'

export interface TerminalWaitResult {
  id: string
  status: TerminalWaitStatus
  matchedTarget?: TerminalWaitTarget
  processState: TerminalProcessState
  agentSignal: TerminalAgentSignal
  generation: number
  tail?: string
}

export interface TerminalProbePresetAvailability {
  id: string
  name: string
  probeBinary?: string
  available: boolean
  builtin: boolean
}

export interface TerminalProbeNodeResult {
  nodeId: string
  online: boolean
  capabilities: NodeTmuxCapabilities
  presets: TerminalProbePresetAvailability[]
}

export interface TerminalCompletionItem {
  id: string
  label: string
  description: string
  reference: {
    pluginId: typeof TERMINAL_PLUGIN_ID
    kind: 'terminal'
    id: string
    label: string
    meta: {
      nodeId: string
      cwd: string
      presetId: string
      processState: TerminalProcessState
      signalKind: TerminalAgentSignalKind
    }
  }
}

// ---------------------------------------------------------------------------
// Interactive WebSocket channel protocol (`builtin:terminal` / `attach`)
// ---------------------------------------------------------------------------

export interface TerminalChannelGrantedScope {
  terminalId: string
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
    }
  | {
      type: 'desynced'
      reason: string
      seq: number
    }

/** Browser -> Server JSON control frames (binary frames are treated as raw input bytes). */
export type TerminalClientControlMessage =
  | { type: 'input'; data: string }
  | { type: 'keys'; keys: string[] }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'focus'; focused: boolean }
  | { type: 'redraw' }
  | { type: 'resync' }
  | { type: 'reconnect' }

// ---------------------------------------------------------------------------
// JSON Schemas for all 13 public actions (plain English descriptions only)
// ---------------------------------------------------------------------------

const AGENT_SIGNAL_SCHEMA = {
  type: 'object',
  required: ['kind', 'source', 'confidence', 'updatedAt'],
  additionalProperties: false,
  properties: {
    kind: {
      type: 'string',
      enum: ['unknown', 'working', 'needs_attention', 'idle_hint'],
      description: 'Observed agent signal classification',
    },
    source: {
      type: 'string',
      enum: ['none', 'hook', 'osc_bell', 'tmux_meta', 'output_heuristic'],
      description: 'Origin channel of the observed signal',
    },
    confidence: {
      type: 'string',
      enum: ['high', 'medium', 'low'],
      description: 'Confidence level of the observed signal',
    },
    summary: {
      type: 'string',
      description: 'Sanitized short summary text (at most 160 characters)',
    },
    updatedAt: {
      type: 'number',
      description: 'Timestamp in epoch milliseconds when the signal updated',
    },
  },
} as const

export const TERMINAL_VIEW_ITEM_SCHEMA = {
  type: 'object',
  required: [
    'id',
    'nodeId',
    'cwd',
    'title',
    'presetId',
    'tmuxSessionName',
    'ownerId',
    'generation',
    'createdAt',
    'desiredState',
    'processState',
    'agentSignal',
    'unreadAttention',
    'attachedClients',
    'cols',
    'rows',
    'nodeOnline',
  ],
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: 'Unique terminal identifier' },
    nodeId: { type: 'string', description: 'Target compute node ID' },
    cwd: { type: 'string', description: 'Working directory on the target node' },
    title: { type: 'string', description: 'Display title of the terminal' },
    presetId: { type: 'string', description: 'Preset identifier used to launch the terminal' },
    tmuxSessionName: { type: 'string', description: 'Isolated tmux session name on the node' },
    ownerId: { type: 'string', description: 'Hub instance owner identifier isolating tmux sockets' },
    generation: { type: 'integer', description: 'Monotonic restart generation counter for CAS checks' },
    requestId: { type: 'string', description: 'Optional idempotency request identifier used during creation' },
    conversationId: { type: 'integer', description: 'Optional associated conversation identifier' },
    createdAt: { type: 'number', description: 'Creation timestamp in epoch milliseconds' },
    desiredState: {
      type: 'string',
      enum: ['open', 'closing'],
      description: 'Persisted desired lifecycle state',
    },
    command: { type: 'string', description: 'Executable command if overridden or from preset' },
    args: {
      type: 'array',
      items: { type: 'string' },
      description: 'Command argument array',
    },
    env: {
      type: 'object',
      additionalProperties: { type: 'string' },
      description: 'Custom non-reserved environment variables',
    },
    processState: {
      type: 'string',
      enum: ['starting', 'running', 'exited', 'offline', 'error'],
      description: 'Objective OS process lifecycle state',
    },
    agentSignal: AGENT_SIGNAL_SCHEMA,
    unreadAttention: {
      type: 'boolean',
      description: 'Whether the terminal has unread attention updates for the user',
    },
    attachedClients: {
      type: 'integer',
      description: 'Number of interactive browser clients currently attached',
    },
    foregroundCommand: {
      type: 'string',
      description: 'Current foreground process command reported by tmux',
    },
    paneTitle: {
      type: 'string',
      description: 'Current pane title reported by tmux',
    },
    cols: { type: 'integer', description: 'Current terminal width in columns' },
    rows: { type: 'integer', description: 'Current terminal height in rows' },
    exitCode: {
      type: ['integer', 'null'],
      description: 'Process exit code when exited',
    },
    lastActivityAt: {
      type: 'number',
      description: 'Last output or input activity timestamp in epoch milliseconds',
    },
    errorMessage: {
      type: 'string',
      description: 'Diagnostic error message when in error state',
    },
    nodeOnline: {
      type: 'boolean',
      description: 'Whether the target compute node is currently online',
    },
  },
} as const

export const TERMINAL_PRESET_SCHEMA = {
  type: 'object',
  required: ['id', 'name'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: 'Unique preset identifier' },
    name: { type: 'string', description: 'Human-readable preset display name' },
    icon: { type: 'string', description: 'HelmxIcon name for the preset' },
    command: { type: 'string', description: 'Executable command name or path (defaults to login shell)' },
    args: {
      type: 'array',
      items: { type: 'string' },
      description: 'Strict argv arguments passed directly without shell interpolation',
    },
    env: {
      type: 'object',
      additionalProperties: { type: 'string' },
      description: 'Custom non-reserved environment variables for the launched process',
    },
    probeBinary: {
      type: 'string',
      description: 'Binary name checked on target nodes via command -v',
    },
    statusStrategy: {
      type: 'string',
      enum: ['shell', 'agent-hook', 'agent-heuristic'],
      description: 'Signal observation strategy for this preset',
    },
    blockedPatterns: {
      type: 'array',
      items: { type: 'string' },
      description: 'Additional prompt substrings indicating blocked waiting for approval',
    },
    builtin: {
      type: 'boolean',
      description: 'Whether this preset originates from built-in defaults',
    },
  },
} as const

// 1. list
export const LIST_INPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    nodeId: { type: 'string', description: 'Optional compute node ID filter' },
    conversationId: { type: 'integer', description: 'Optional associated conversation ID filter' },
  },
} as const

export const LIST_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['items'],
  additionalProperties: false,
  properties: {
    items: {
      type: 'array',
      items: TERMINAL_VIEW_ITEM_SCHEMA,
      description: 'Managed terminals merged with live three-axis runtime state',
    },
  },
} as const

// 2. probe_node
export const PROBE_NODE_INPUT_SCHEMA = {
  type: 'object',
  required: ['nodeId'],
  additionalProperties: false,
  properties: {
    nodeId: { type: 'string', description: 'Target compute node ID to probe' },
    refresh: { type: 'boolean', description: 'Force re-running the probe instead of returning cached results' },
  },
} as const

export const PROBE_NODE_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['nodeId', 'online', 'capabilities', 'presets'],
  additionalProperties: false,
  properties: {
    nodeId: { type: 'string', description: 'Probed compute node ID' },
    online: { type: 'boolean', description: 'Whether the node is currently online' },
    capabilities: {
      type: 'object',
      required: [
        'platform',
        'supported',
        'tmuxAvailable',
        'supportsControlMode',
        'supportsExtendedKeys',
        'supportsAllowPassthrough',
        'supportsSubscription',
        'supportsPauseAfter',
        'supportsSendKeysHexUtf8',
        'installedBinaries',
        'probedAt',
      ],
      additionalProperties: false,
      properties: {
        platform: { type: 'string', description: 'Target node OS platform identifier' },
        supported: { type: 'boolean', description: 'Whether persistent terminals are supported on this platform' },
        tmuxAvailable: { type: 'boolean', description: 'Whether tmux >= 3.0 is installed and usable' },
        tmuxVersion: { type: 'string', description: 'Detected tmux version string' },
        supportsControlMode: { type: 'boolean', description: 'Whether tmux -C control mode is supported' },
        supportsExtendedKeys: { type: 'boolean', description: 'Whether tmux extended-keys option is supported' },
        supportsAllowPassthrough: { type: 'boolean', description: 'Whether tmux allow-passthrough option is supported' },
        supportsSubscription: { type: 'boolean', description: 'Whether tmux refresh-client -B subscriptions are supported' },
        supportsPauseAfter: { type: 'boolean', description: 'Whether tmux pause-after flow control is supported' },
        supportsSendKeysHexUtf8: { type: 'boolean', description: 'Whether tmux send-keys -H handles multi-byte UTF-8 safely' },
        installedBinaries: {
          type: 'object',
          additionalProperties: { type: 'boolean' },
          description: 'Map of probed binary names to PATH availability',
        },
        probedAt: { type: 'number', description: 'Probe completion timestamp in epoch milliseconds' },
        errorCode: { type: 'string', description: 'Diagnostic error code when unsupported or unavailable' },
        errorMessage: { type: 'string', description: 'Human-readable diagnostic message when unsupported or unavailable' },
      },
    },
    presets: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'name', 'available', 'builtin'],
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: 'Preset identifier' },
          name: { type: 'string', description: 'Preset display name' },
          probeBinary: { type: 'string', description: 'Binary checked for availability' },
          available: { type: 'boolean', description: 'Whether the preset binary is available on this node' },
          builtin: { type: 'boolean', description: 'Whether this is a built-in preset' },
        },
      },
      description: 'Preset availability summary for the probed node',
    },
  },
} as const

// 3. create
export const CREATE_INPUT_SCHEMA = {
  type: 'object',
  required: ['nodeId', 'cwd'],
  additionalProperties: false,
  properties: {
    nodeId: { type: 'string', description: 'Target compute node ID' },
    cwd: { type: 'string', description: 'Absolute working directory path on the target node' },
    presetId: { type: 'string', description: 'Preset identifier (defaults to shell)' },
    title: { type: 'string', description: 'Optional display title (1 to 120 characters)' },
    command: { type: 'string', description: 'Optional command override (disallowed for restricted cwd profiles unless in presets)' },
    args: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional command arguments array (passed strictly as argv)',
    },
    env: {
      type: 'object',
      additionalProperties: { type: 'string' },
      description: 'Optional custom non-reserved environment variables',
    },
    cols: { type: 'integer', minimum: MIN_TERMINAL_COLS, maximum: MAX_TERMINAL_COLS, description: 'Initial terminal columns' },
    rows: { type: 'integer', minimum: MIN_TERMINAL_ROWS, maximum: MAX_TERMINAL_ROWS, description: 'Initial terminal rows' },
    requestId: { type: 'string', description: 'Optional idempotency key to prevent duplicate terminal creation on retry' },
    conversationId: { type: 'integer', description: 'Optional associated conversation ID' },
  },
} as const

export const CREATE_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['item', 'deduplicated'],
  additionalProperties: false,
  properties: {
    item: TERMINAL_VIEW_ITEM_SCHEMA,
    deduplicated: {
      type: 'boolean',
      description: 'True when an existing session matching requestId was returned instead of creating a new one',
    },
  },
} as const

// 4. read
export const READ_INPUT_SCHEMA = {
  type: 'object',
  required: ['id'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: 'Target terminal ID' },
    lines: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_READ_LINES,
      description: 'Number of tail lines to read (defaults to 120, max 500)',
    },
    ansi: {
      type: 'boolean',
      description: 'Include ANSI escape sequences when reading live tmux scrollback',
    },
  },
} as const

export const READ_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['id', 'content', 'lines', 'truncated', 'source', 'processState', 'generation'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: 'Target terminal ID' },
    content: { type: 'string', description: 'Captured terminal output content' },
    lines: { type: 'integer', description: 'Number of lines returned' },
    truncated: { type: 'boolean', description: 'Whether output was truncated to fit line or size bounds' },
    source: {
      type: 'string',
      enum: ['live_tmux', 'cached_tail'],
      description: 'Authoritative live tmux capture or offline cached ring buffer fallback',
    },
    processState: {
      type: 'string',
      enum: ['starting', 'running', 'exited', 'offline', 'error'],
      description: 'Current objective process state of the terminal',
    },
    generation: { type: 'integer', description: 'Current terminal restart generation' },
  },
} as const

// 5. send
export const SEND_INPUT_SCHEMA = {
  type: 'object',
  required: ['id'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: 'Target terminal ID' },
    text: {
      type: 'string',
      description: 'Literal UTF-8 text to write to the terminal (max 65536 bytes)',
    },
    enter: {
      type: 'boolean',
      description: 'Send Enter key after literal text',
    },
    keys: {
      type: 'array',
      items: { type: 'string' },
      description: 'Allowlisted named keys to send (for example Enter, Escape, C-c, Up)',
    },
    requestId: {
      type: 'string',
      description: 'Optional idempotency key deduplicated in memory for 10 minutes',
    },
    expectedGeneration: {
      type: 'integer',
      minimum: 1,
      description: 'Optional CAS guard matching the current terminal generation',
    },
  },
} as const

export const SEND_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['id', 'accepted', 'deduplicated', 'generation'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: 'Target terminal ID' },
    accepted: { type: 'boolean', description: 'Whether the input was accepted for delivery' },
    deduplicated: { type: 'boolean', description: 'True when skipped due to matching requestId in LRU cache' },
    generation: { type: 'integer', description: 'Current terminal restart generation' },
  },
} as const

// 6. wait
export const WAIT_INPUT_SCHEMA = {
  type: 'object',
  required: ['id'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: 'Target terminal ID' },
    targets: {
      type: 'array',
      items: {
        type: 'string',
        enum: ['needs_attention', 'idle_hint', 'exited', 'offline'],
      },
      description: 'Target states to wait for (defaults to needs_attention, idle_hint, exited, offline)',
    },
    timeoutMs: {
      type: 'integer',
      minimum: 100,
      maximum: MAX_WAIT_TIMEOUT_MS,
      description: 'Wait timeout in milliseconds (defaults to 60000, max 300000)',
    },
    includeTailLines: {
      type: 'integer',
      minimum: 0,
      maximum: 100,
      description: 'Optional number of tail lines to include in the wait response',
    },
  },
} as const

export const WAIT_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['id', 'status', 'processState', 'agentSignal', 'generation'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: 'Target terminal ID' },
    status: {
      type: 'string',
      enum: ['matched', 'timeout', 'cancelled'],
      description: 'Outcome of the wait call',
    },
    matchedTarget: {
      type: 'string',
      enum: ['needs_attention', 'idle_hint', 'exited', 'offline'],
      description: 'Target condition that satisfied the wait when status is matched',
    },
    processState: {
      type: 'string',
      enum: ['starting', 'running', 'exited', 'offline', 'error'],
      description: 'Current objective process state',
    },
    agentSignal: AGENT_SIGNAL_SCHEMA,
    generation: { type: 'integer', description: 'Current terminal restart generation' },
    tail: { type: 'string', description: 'Optional recent stripped terminal output tail' },
  },
} as const

// 7. restart
export const RESTART_INPUT_SCHEMA = {
  type: 'object',
  required: ['id'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: 'Target terminal ID to restart' },
    expectedGeneration: {
      type: 'integer',
      minimum: 1,
      description: 'Optional CAS guard rejecting concurrent restarts on generation mismatch',
    },
  },
} as const

export const RESTART_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['item'],
  additionalProperties: false,
  properties: {
    item: TERMINAL_VIEW_ITEM_SCHEMA,
  },
} as const

// 8. rename
export const RENAME_INPUT_SCHEMA = {
  type: 'object',
  required: ['id', 'title'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: 'Target terminal ID' },
    title: { type: 'string', description: 'New display title (1 to 120 printable characters)' },
  },
} as const

export const RENAME_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['item'],
  additionalProperties: false,
  properties: {
    item: TERMINAL_VIEW_ITEM_SCHEMA,
  },
} as const

// 9. close
export const CLOSE_INPUT_SCHEMA = {
  type: 'object',
  required: ['id'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: 'Target terminal ID to close and destroy' },
  },
} as const

export const CLOSE_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['id', 'closed', 'tombstoned'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: 'Closed terminal ID' },
    closed: { type: 'boolean', description: 'True when the terminal was closed or scheduled for remote cleanup' },
    tombstoned: {
      type: 'boolean',
      description: 'True when the node was offline and the terminal was marked closing for reconcile cleanup',
    },
  },
} as const

// 10. presets_list
export const PRESETS_LIST_INPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {},
} as const

export const PRESETS_LIST_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['items'],
  additionalProperties: false,
  properties: {
    items: {
      type: 'array',
      items: TERMINAL_PRESET_SCHEMA,
      description: 'Effective built-in and custom terminal presets',
    },
  },
} as const

// 11. preset_save
export const PRESET_SAVE_INPUT_SCHEMA = {
  type: 'object',
  required: ['id', 'name'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: 'Preset identifier (letters, digits, hyphens, underscores)' },
    name: { type: 'string', description: 'Human-readable preset display name' },
    icon: { type: 'string', description: 'Optional HelmxIcon name' },
    command: { type: 'string', description: 'Optional executable command (omitted uses default login shell)' },
    args: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional argv argument list',
    },
    env: {
      type: 'object',
      additionalProperties: { type: 'string' },
      description: 'Optional custom non-reserved environment variables',
    },
    probeBinary: { type: 'string', description: 'Optional binary name probed via command -v' },
    statusStrategy: {
      type: 'string',
      enum: ['shell', 'agent-hook', 'agent-heuristic'],
      description: 'Signal observation strategy for the preset',
    },
    blockedPatterns: {
      type: 'array',
      items: { type: 'string' },
      description: 'Additional prompt substrings indicating blocked waiting for approval',
    },
  },
} as const

export const PRESET_SAVE_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['item'],
  additionalProperties: false,
  properties: {
    item: TERMINAL_PRESET_SCHEMA,
  },
} as const

// 12. preset_delete
export const PRESET_DELETE_INPUT_SCHEMA = {
  type: 'object',
  required: ['id'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: 'Custom preset ID to delete or overridden built-in preset ID to reset' },
  },
} as const

export const PRESET_DELETE_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['id', 'deleted', 'resetToBuiltin'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: 'Target preset ID' },
    deleted: { type: 'boolean', description: 'True when a custom preset or override was removed' },
    resetToBuiltin: { type: 'boolean', description: 'True when an overridden built-in preset was restored to defaults' },
  },
} as const

// 13. complete_terminals
export const COMPLETE_TERMINALS_INPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    query: { type: 'string', description: 'Optional filter text for matching terminals' },
    limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum candidate count (defaults to 20)' },
    nodeId: { type: 'string', description: 'Optional compute node filter' },
  },
} as const

export const COMPLETE_TERMINALS_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['items'],
  additionalProperties: false,
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'label', 'description', 'reference'],
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: 'Terminal ID' },
          label: { type: 'string', description: 'Primary completion display label' },
          description: { type: 'string', description: 'Secondary completion detail text' },
          reference: {
            type: 'object',
            required: ['pluginId', 'kind', 'id', 'label', 'meta'],
            additionalProperties: false,
            properties: {
              pluginId: { type: 'string', description: 'Origin plugin ID' },
              kind: { type: 'string', enum: ['terminal'], description: 'Reference kind' },
              id: { type: 'string', description: 'Referenced terminal ID' },
              label: { type: 'string', description: 'Reference display label' },
              meta: {
                type: 'object',
                required: ['nodeId', 'cwd', 'presetId', 'processState', 'signalKind'],
                additionalProperties: false,
                properties: {
                  nodeId: { type: 'string', description: 'Compute node ID' },
                  cwd: { type: 'string', description: 'Terminal working directory' },
                  presetId: { type: 'string', description: 'Preset ID' },
                  processState: {
                    type: 'string',
                    enum: ['starting', 'running', 'exited', 'offline', 'error'],
                    description: 'Terminal process state',
                  },
                  signalKind: {
                    type: 'string',
                    enum: ['unknown', 'working', 'needs_attention', 'idle_hint'],
                    description: 'Terminal agent signal kind',
                  },
                },
              },
            },
          },
        },
      },
      description: 'Structured completion candidates for @ context references',
    },
  },
} as const
