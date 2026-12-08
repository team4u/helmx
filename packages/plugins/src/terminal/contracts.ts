/**
 * Shared backend contracts, constants, domain types, WebSocket protocol frames,
 * and JSON Schemas for `builtin:terminal`.
 *
 * Notice: all JSON Schema `description` fields are kept in plain English
 * to satisfy `plugin-display-metadata.test.ts` execution-copy invariants.
 */

import type { LocalizedText, WorkspaceTabStatusItem, WorkspaceTabStatusTone } from '@helmx/protocol'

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
export const MAX_STEP_TEXT_LENGTH = 512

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

export interface TerminalPresetModelOption {
  id: string
  label: string
}

export interface TerminalPresetModelItem {
  id: string
  label: string
  source: 'static' | 'cli'
}

export interface TerminalPresetModelsResult {
  presetId: string
  supported: boolean
  modelFlag?: string
  defaultModel?: string
  probed: boolean
  probeReason?: string
  items: TerminalPresetModelItem[]
}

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
export type TerminalPublicPreset = Omit<
  TerminalPreset,
  'command' | 'args' | 'env'
>

/** Effective (internal) preset: public metadata merged with its private launch configuration. */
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
  workingPatterns?: string[]
  modelFlag?: string
  defaultModel?: string
  models?: TerminalPresetModelOption[]
  builtin?: boolean
}

export interface TerminalPresetsDoc {
  items: TerminalPublicPreset[]
  hiddenBuiltinIds?: string[]
}

/**
 * Public session record (persisted in the public `sessions` doc and returned by
 * `list`/`create`/`restart`/`rename`). Never carries launch configuration; build it via
 * `toPublicSession` so unknown or legacy keys cannot sneak into the doc or a DTO.
 */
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
  /** Selected CLI model identifier persisted so `restart` preserves model choice. */
  model?: string
}

export interface TerminalWorkspaceFileItem {
  path: string
  name: string
  dir: string
  icon: string
}

export type TerminalKeybindingStepKind = 'key' | 'text' | 'delay' | 'raw'

export interface TerminalKeybindingStep {
  kind: TerminalKeybindingStepKind
  value: string
  delayMs?: number
}

export type TerminalKeybindingTarget = 'terminal' | 'sendbox'

export interface TerminalKeybinding {
  id: string
  label: string
  icon?: string
  steps: TerminalKeybindingStep[]
  showInDesktop?: boolean
  presetIds?: string[]
  target?: TerminalKeybindingTarget
  builtin?: boolean
}

export interface TerminalPreferencesDoc {
  keybindings: TerminalKeybinding[]
  mobileToolbarIds: string[]
  updatedAt: number
}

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
    steps: kb.steps.map((s) => ({ ...s })),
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
  offset: number
  totalLines: number
  hasMore: boolean
  alternateScreen: boolean
  matchCount?: number
}

export type TerminalBracketedPasteMode = 'auto' | boolean

export interface TerminalSendStep {
  text?: string
  key?: string
  delayMs?: number
}

export type TerminalWaitTarget = 'needs_attention' | 'idle_hint' | 'exited' | 'offline'

export type TerminalWaitMatchedTarget = TerminalWaitTarget | 'match_text'

export type TerminalWaitStatus = 'matched' | 'timeout' | 'cancelled'

export interface TerminalWaitResult {
  id: string
  status: TerminalWaitStatus
  matchedTarget?: TerminalWaitMatchedTarget
  matchedLine?: string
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
  insertText: string
  hint: string
  icon: string
  reference: {
    provider: typeof TERMINAL_PLUGIN_ID
    id: string
    label: string
    hint: string
    icon: string
    target: string
  }
}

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
    model: {
      type: 'string',
      description: 'Optional CLI model identifier injected via preset modelFlag',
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
    workingPatterns: {
      type: 'array',
      items: { type: 'string' },
      description: 'Additional bottom-pane substrings indicating active work (3..120 printable chars)',
    },
    modelFlag: {
      type: 'string',
      description: 'CLI flag name used to pass a selected model (for example --model)',
    },
    defaultModel: {
      type: 'string',
      description: 'Default CLI model identifier suggested for this preset',
    },
    models: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'label'],
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: 'CLI model identifier' },
          label: { type: 'string', description: 'Human-readable model display label' },
        },
      },
      description: 'Curated static model options supported by this preset',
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
    model: { type: 'string', description: 'Optional CLI model identifier injected via the preset modelFlag' },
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
      description: 'Number of lines to return per page (defaults to 120, max 500)',
    },
    ansi: {
      type: 'boolean',
      description: 'Include ANSI escape sequences when reading live tmux scrollback',
    },
    offset: {
      type: 'integer',
      minimum: 0,
      maximum: MAX_READ_OFFSET,
      description: 'Number of lines to skip from the bottom for pagination (defaults to 0, max 50000)',
    },
    grep: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_READ_GREP_LENGTH,
      description: 'Optional literal substring filter (1 to 256 characters, linear search without regex)',
    },
    caseSensitive: {
      type: 'boolean',
      description: 'Use case-sensitive matching for grep (defaults to false)',
    },
    contextLines: {
      type: 'integer',
      minimum: 0,
      maximum: MAX_READ_CONTEXT_LINES,
      description: 'Number of surrounding context lines around each grep match (defaults to 2, max 10)',
    },
  },
} as const

export const READ_OUTPUT_SCHEMA = {
  type: 'object',
  required: [
    'id',
    'content',
    'lines',
    'truncated',
    'source',
    'processState',
    'generation',
    'offset',
    'totalLines',
    'hasMore',
    'alternateScreen',
  ],
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: 'Target terminal ID' },
    content: { type: 'string', description: 'Captured terminal output content' },
    lines: { type: 'integer', description: 'Number of lines returned in this page' },
    truncated: { type: 'boolean', description: 'Whether output was truncated or sliced to fit bounds' },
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
    offset: { type: 'integer', description: 'Number of lines skipped from the bottom' },
    totalLines: { type: 'integer', description: 'Total available lines before pagination' },
    hasMore: { type: 'boolean', description: 'Whether earlier lines exist beyond this page' },
    alternateScreen: {
      type: 'boolean',
      description: 'Whether the tmux pane is currently using the alternate screen buffer',
    },
    matchCount: {
      type: 'integer',
      description: 'Total number of matching lines when grep is provided',
    },
  },
} as const

// 5. send
const SEND_STEP_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    text: {
      type: 'string',
      description: 'Literal UTF-8 text to write in this step (max 4096 bytes)',
    },
    key: {
      type: 'string',
      description: 'Allowlisted named key to press in this step (for example Enter, Escape, Down, BTab)',
    },
    delayMs: {
      type: 'integer',
      minimum: 0,
      maximum: MAX_STEP_DELAY_MS,
      description: 'Delay in milliseconds for this step (0 to 5000)',
    },
  },
  // A step must carry at least one non-empty action: `{}` (or `{ text: '' }` alone) is rejected at the schema boundary.
  anyOf: [
    { required: ['text'], properties: { text: { minLength: 1 } } },
    { required: ['key'] },
    { required: ['delayMs'] },
  ],
} as const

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
      minItems: 1,
      maxItems: MAX_SEND_KEYS,
      items: { type: 'string' },
      description: `Allowlisted named keys to send, at most ${MAX_SEND_KEYS} (for example Enter, Escape, C-c, Up)`,
    },
    bracketedPaste: {
      enum: ['auto', true, false],
      description:
        'Bracketed paste wrapping mode: auto wraps multiline text for known TUI or agent sessions, true always wraps, false disables wrapping',
    },
    enterDelayMs: {
      type: 'integer',
      minimum: 0,
      maximum: MAX_ENTER_DELAY_MS,
      description:
        'Delay in milliseconds before sending Enter after text (defaults to 40 for bracketed paste or multiline text, otherwise 0)',
    },
    steps: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_SEND_STEPS,
      items: SEND_STEP_SCHEMA,
      description: 'Ordered multi-step input sequence (1 to 32 steps, total delay at most 30000 ms)',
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
      description:
        'Target states to wait for (defaults to needs_attention, idle_hint, exited, offline; or exited, offline when matchText is provided)',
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
    matchText: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_WAIT_MATCH_TEXT_LENGTH,
      description: 'Optional literal substring to wait for in terminal output (1 to 256 characters, linear search without regex)',
    },
    matchCaseSensitive: {
      type: 'boolean',
      description: 'Use case-sensitive matching for matchText (defaults to false)',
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
      enum: ['needs_attention', 'idle_hint', 'exited', 'offline', 'match_text'],
      description: 'Target condition that satisfied the wait when status is matched',
    },
    matchedLine: {
      type: 'string',
      description: 'Sanitized snippet of the line that matched matchText (at most 240 characters)',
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
    closed: { type: 'boolean', description: 'True when the terminal was closed or kept as a closing tombstone for remote cleanup retry' },
    tombstoned: {
      type: 'boolean',
      description:
        'True when remote cleanup could not be confirmed (node offline or kill-session failed); the terminal is kept as a closing tombstone and reconcile retries the cleanup',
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
    command: {
      type: 'string',
      description:
        'Executable command; stored privately and never echoed back. Omitted keeps the existing command of an existing preset (new presets default to the login shell)',
    },
    args: {
      type: 'array',
      maxItems: MAX_ARGS_COUNT,
      items: { type: 'string', maxLength: MAX_ARG_LENGTH },
      description: 'Strict argv argument list; stored privately. Omitted keeps the existing arguments of an existing preset',
    },
    env: {
      type: 'object',
      additionalProperties: { type: 'string' },
      description:
        'Custom non-reserved environment variables; stored privately and never echoed back. Omitted keeps the existing launch configuration of an existing preset',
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
    workingPatterns: {
      type: 'array',
      items: { type: 'string' },
      description: 'Additional bottom-pane substrings indicating active work (3..120 printable chars)',
    },
    modelFlag: {
      type: 'string',
      description: 'Optional CLI flag used to pass a model identifier (for example --model)',
    },
    defaultModel: {
      type: 'string',
      description: 'Optional default CLI model identifier for this preset',
    },
    models: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'label'],
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: 'CLI model identifier' },
          label: { type: 'string', description: 'Human-readable model label' },
        },
      },
      description: 'Optional static model options for this preset',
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
    conversationId: { type: 'integer', description: 'Optional conversation context ID passed by composer completion' },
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
        required: ['id', 'label', 'insertText', 'hint', 'icon', 'reference'],
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: 'Terminal ID' },
          label: { type: 'string', description: 'Primary completion display label' },
          insertText: { type: 'string', description: 'Text inserted into composer (empty when staging a structured context reference)' },
          hint: { type: 'string', description: 'Secondary completion detail text' },
          icon: { type: 'string', description: 'HelmxIcon name for the completion entry' },
          reference: {
            type: 'object',
            required: ['provider', 'id', 'label', 'hint', 'icon', 'target'],
            additionalProperties: false,
            properties: {
              provider: { type: 'string', description: 'Origin plugin ID' },
              id: { type: 'string', description: 'Referenced terminal ID' },
              label: { type: 'string', description: 'Reference display label' },
              hint: { type: 'string', description: 'Reference detail hint' },
              icon: { type: 'string', description: 'HelmxIcon name for the staged capsule' },
              target: { type: 'string', description: 'Deep-link navigation target for the terminal' },
            },
          },
        },
      },
      description: 'Structured completion candidates for @ context references',
    },
  },
} as const

// 14. preset_models
export const PRESET_MODELS_INPUT_SCHEMA = {
  type: 'object',
  required: ['presetId'],
  additionalProperties: false,
  properties: {
    presetId: { type: 'string', description: 'Target terminal preset identifier' },
    nodeId: { type: 'string', description: 'Optional compute node ID for live CLI model probing (defaults to local)' },
    refresh: { type: 'boolean', description: 'Bypass the 5-minute TTL cache and re-probe live CLI models' },
  },
} as const

export const PRESET_MODELS_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['presetId', 'supported', 'probed', 'items'],
  additionalProperties: false,
  properties: {
    presetId: { type: 'string', description: 'Resolved terminal preset identifier' },
    supported: { type: 'boolean', description: 'Whether this preset supports model selection via modelFlag' },
    modelFlag: { type: 'string', description: 'CLI flag name used to inject the selected model' },
    defaultModel: { type: 'string', description: 'Suggested default model identifier' },
    probed: { type: 'boolean', description: 'True when live CLI model discovery succeeded' },
    probeReason: { type: 'string', description: 'Diagnostic reason when live CLI probing was skipped or failed' },
    items: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'label', 'source'],
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: 'CLI model identifier' },
          label: { type: 'string', description: 'Human-readable model display label' },
          source: {
            type: 'string',
            enum: ['static', 'cli'],
            description: 'Whether this option came from curated static defaults or live CLI probing',
          },
        },
      },
      description: 'Merged deduplicated model options available for the preset',
    },
  },
} as const

// 15. list_workspace_files
export const LIST_WORKSPACE_FILES_INPUT_SCHEMA = {
  type: 'object',
  required: ['id'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: 'Target terminal ID whose working directory is scanned' },
    query: { type: 'string', description: 'Optional space-tokenized filter matched against file names and paths' },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 50,
      description: 'Maximum number of matching files to return (defaults to 20, max 50)',
    },
  },
} as const

export const LIST_WORKSPACE_FILES_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['items'],
  additionalProperties: false,
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        required: ['path', 'name', 'dir', 'icon'],
        additionalProperties: false,
        properties: {
          path: { type: 'string', description: 'Normalized POSIX relative path inside the terminal working directory' },
          name: { type: 'string', description: 'File basename' },
          dir: { type: 'string', description: 'Parent directory relative path (empty for root files)' },
          icon: { type: 'string', description: 'HelmxIcon name for the file entry' },
        },
      },
      description: 'Ranked workspace file suggestions for SendBox @ autocomplete',
    },
  },
} as const

export interface TerminalClearResult {
  id: string
  clearedHistory: boolean
  alternateScreen: boolean
}

export interface TerminalPruneExitedResult {
  closedIds: string[]
  tombstonedIds: string[]
  skippedCount: number
}

// 16 & 17. preferences_get / preferences_save
const KEYBINDING_STEP_SCHEMA = {
  type: 'object',
  required: ['kind', 'value'],
  additionalProperties: false,
  properties: {
    kind: {
      type: 'string',
      enum: ['key', 'text', 'delay', 'raw'],
      description: 'Step execution kind (allowlisted named key, literal text, delay, or raw sequence)',
    },
    value: {
      type: 'string',
      description: 'Named key, text payload, raw sequence, or empty string for delay steps',
    },
    delayMs: {
      type: 'integer',
      minimum: 0,
      maximum: MAX_STEP_DELAY_MS,
      description: 'Delay duration in milliseconds (0 to 5000)',
    },
  },
} as const

const KEYBINDING_SCHEMA = {
  type: 'object',
  required: ['id', 'label', 'steps'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: 'Unique keybinding identifier' },
    label: { type: 'string', description: 'Short display label for the keycap or shortcut button' },
    icon: { type: 'string', description: 'Optional HelmxIcon name displayed beside the shortcut label' },
    steps: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_KEYBINDING_STEPS,
      items: KEYBINDING_STEP_SCHEMA,
      description: 'Ordered macro execution steps',
    },
    showInDesktop: {
      type: 'boolean',
      description: 'Whether this shortcut is displayed in the desktop shortcut popover',
    },
    presetIds: {
      type: 'array',
      maxItems: 16,
      items: { type: 'string' },
      description: 'Optional preset IDs where this shortcut is recommended (empty or omitted means all presets)',
    },
    target: {
      type: 'string',
      enum: ['terminal', 'sendbox'],
      description: 'Execution target: terminal sends directly to PTY, sendbox inserts text into SendBox for editing',
    },
    builtin: {
      type: 'boolean',
      description: 'Whether this shortcut originated from built-in defaults',
    },
  },
} as const

export const PREFERENCES_GET_INPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {},
} as const

export const PREFERENCES_SAVE_INPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    keybindings: {
      type: 'array',
      maxItems: MAX_KEYBINDINGS,
      items: KEYBINDING_SCHEMA,
      description: 'Updated list of server-synced terminal macro keybindings',
    },
    mobileToolbarIds: {
      type: 'array',
      maxItems: MAX_MOBILE_TOOLBAR_IDS,
      items: { type: 'string' },
      description: 'Ordered mobile toolbar button and custom macro IDs (for example esc or kb:kb-shift-tab)',
    },
  },
} as const

export const PREFERENCES_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['keybindings', 'mobileToolbarIds', 'updatedAt'],
  additionalProperties: false,
  properties: {
    keybindings: {
      type: 'array',
      items: KEYBINDING_SCHEMA,
      description: 'Server-synced terminal macro keybindings',
    },
    mobileToolbarIds: {
      type: 'array',
      items: { type: 'string' },
      description: 'Ordered mobile toolbar button and custom macro IDs',
    },
    updatedAt: {
      type: 'number',
      description: 'Last update timestamp in epoch milliseconds',
    },
  },
} as const

// 18. clear
export const CLEAR_INPUT_SCHEMA = {
  type: 'object',
  required: ['id'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: 'Target terminal ID to clear screen and scrollback history' },
  },
} as const

export const CLEAR_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['id', 'clearedHistory', 'alternateScreen'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: 'Cleared terminal ID' },
    clearedHistory: {
      type: 'boolean',
      description: 'Whether tmux scrollback history was cleared (false when alternate screen is active)',
    },
    alternateScreen: {
      type: 'boolean',
      description: 'Whether the pane was in alternate screen mode (only redrawn without wiping history)',
    },
  },
} as const

// 19. prune_exited
export const PRUNE_EXITED_INPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    nodeId: {
      type: 'string',
      description: 'Optional compute node ID filter so only exited terminals on that node are pruned',
    },
    onlyClean: {
      type: 'boolean',
      description: 'When true, only close exited terminals with exitCode === 0 (preserving non-zero crash logs)',
    },
  },
} as const

export const PRUNE_EXITED_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['closedIds', 'tombstonedIds', 'skippedCount'],
  additionalProperties: false,
  properties: {
    closedIds: {
      type: 'array',
      items: { type: 'string' },
      description: 'IDs of exited terminals closed and destroyed immediately',
    },
    tombstonedIds: {
      type: 'array',
      items: { type: 'string' },
      description: 'IDs of exited terminals on offline nodes marked as closing tombstones',
    },
    skippedCount: {
      type: 'integer',
      minimum: 0,
      description: 'Count of non-exited or filtered-out terminals left untouched',
    },
  },
} as const
