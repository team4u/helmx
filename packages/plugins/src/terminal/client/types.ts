/**
 * Client-side DTOs, WS channel protocol types, 3-axis status helpers,
 * persisted-state parsers, and bilingual UI copy for `builtin:terminal`.
 * Pure TypeScript module (no React components; Fast Refresh safe).
 *
 * Domain types are pulled from `../contracts.js` with `import type` only (erased at compile time,
 * so no server runtime code reaches the browser bundle). Runtime constants (doc names and
 * `BUILTIN_DEFAULT_PRESETS`) must stay inside `client/`: the plugin bundler confines runtime
 * imports to `clientRoot`.
 */
import {
  formatTime,
  resolveLocalizedText,
  type BadgeTone,
  type HelmxIconName,
  type HelmxLocale,
  type LocalizedText,
  type StatusLightTone,
} from '@helmx/ui'
import type { HostNodesSlice, NodeInfo, PluginSummary, Profile } from '@helmx/protocol/browser'
import type {
  CreateTerminalInput,
  NodeTmuxCapabilities,
  TerminalAgentSignal,
  TerminalAgentSignalConfidence,
  TerminalAgentSignalKind,
  TerminalAgentSignalSource,
  TerminalClientControlMessage,
  TerminalDetailedRuntime,
  TerminalDesiredState,
  TerminalPresetModelOption,
  TerminalPresetModelsResult,
  TerminalPresetsDoc,
  TerminalProcessState,
  TerminalProbePresetAvailability,
  TerminalPublicPreset,
  TerminalRecentWorkspaceItem,
  TerminalServerControlMessage,
  TerminalSession,
  TerminalStatusStrategy,
  TerminalSummaryEntry as TerminalSummaryEntryContract,
  TerminalViewItem,
} from '../contracts.js'
import {
  asRecord,
  opt,
  parseRecordList,
  readBool,
  readEnum,
  readFiniteNum,
  readNonBlank,
  readNonNegInt,
  readOptBool,
  readOptEnum,
  readOptFiniteNum,
  readSafeInt,
  readStr,
  readTrimmed,
} from './parse-helpers.ts'

export const TERMINAL_PLUGIN_ID = 'builtin:terminal' as const
export const TERMINAL_SCREEN_ID = 'workspace' as const
export const TERMINAL_SESSIONS_DOC = 'sessions' as const
export const TERMINAL_PRESETS_DOC = 'presets' as const
export const TERMINAL_SUMMARY_DOC = 'summary' as const
export const TERMINAL_CHANNEL_ID = 'attach' as const

export const TERMINAL_DESKTOP_DEFAULT_FONT_SIZE = 14
export const TERMINAL_MOBILE_DEFAULT_FONT_SIZE = 13
export const TERMINAL_DEFAULT_FONT_SIZE = TERMINAL_DESKTOP_DEFAULT_FONT_SIZE
export const TERMINAL_MIN_FONT_SIZE = 10
export const TERMINAL_MAX_FONT_SIZE = 24

export const TERMINAL_DESKTOP_FONT_SIZE_KEY = 'terminal-font-size' as const
export const TERMINAL_MOBILE_FONT_SIZE_KEY = 'terminal-font-size-mobile' as const

export function resolveDefaultTerminalFontSize(isMobile: boolean): number {
  return isMobile ? TERMINAL_MOBILE_DEFAULT_FONT_SIZE : TERMINAL_DESKTOP_DEFAULT_FONT_SIZE
}

// Shared `builtin:terminal` contract types (single source of truth: `../contracts.ts`).
export type {
  TerminalAgentSignal,
  TerminalAgentSignalConfidence,
  TerminalAgentSignalKind,
  TerminalAgentSignalSource,
  TerminalDesiredState,
  TerminalPresetModelOption,
  TerminalPresetModelsResult,
  TerminalPresetsDoc,
  TerminalProcessState,
  TerminalRecentWorkspaceItem,
  TerminalSession,
  TerminalStatusStrategy,
}
export type { CreateTerminalInput }
export type TerminalPreset = TerminalPublicPreset

/** Discrete per-terminal state the browser reads from the `summary` doc (tab tone/label stay host-side). */
export type TerminalSummaryEntry = Pick<
  TerminalSummaryEntryContract,
  'id' | 'title' | 'processState' | 'signalKind' | 'unreadAttention' | 'attachedClients'
>

/**
 * Runtime detail merged per terminal: the WS `runtime` frame body (`TerminalDetailedRuntime`) or the
 * runtime subset of a `list` item; `nodeOnline` only arrives through `list`.
 */
export type TerminalRuntimeDetail = Partial<TerminalDetailedRuntime> &
  Pick<TerminalDetailedRuntime, 'id' | 'processState'> & { nodeOnline?: boolean }

/** `list` view item synthesized in the browser from `sessions` + `summary` + runtime details (size unknown before hydration). */
export type TerminalListItem = Omit<TerminalViewItem, 'cols' | 'rows'> & { cols?: number; rows?: number }

export type TerminalProbePresetStatus = Pick<TerminalProbePresetAvailability, 'id' | 'available'>

/**
 * Browser projection of `probe_node`: exactly the capability fields the UI renders. The backend
 * diagnostics (`errorCode` / `errorMessage` / `installHint`), build identity (`arch` /
 * `buildCommit` / `buildDate`) and runtime identity (`defaultShell` / `managedBinDir`) drive the
 * blocked-state banner and the structured install guide for both `tmux` and `psmux` nodes.
 */
export interface TerminalProbeNodeResult {
  nodeId: string
  online: boolean
  capabilities: Pick<
    NodeTmuxCapabilities,
    | 'platform'
    | 'supported'
    | 'backend'
    | 'status'
    | 'available'
    | 'version'
    | 'arch'
    | 'buildCommit'
    | 'buildDate'
    | 'defaultShell'
    | 'managedBinDir'
    | 'installHint'
    | 'errorCode'
    | 'errorMessage'
  >
  presets: TerminalProbePresetStatus[]
}

export interface TerminalCreateResult {
  item: TerminalViewItem
  deduplicated: boolean
}

export type TerminalResetFrame = Extract<TerminalServerControlMessage, { type: 'reset' }>
export type TerminalStatusFrame = Extract<TerminalServerControlMessage, { type: 'status' }>

/** Server -> browser JSON frames: plugin control messages plus the gateway handshake reply / rejection. */
export type TerminalServerControlFrame =
  | TerminalServerControlMessage
  | { type: 'ok' }
  | { type: 'error'; code?: string; message?: string }

/** Browser -> server JSON frames: plugin control messages plus the gateway first-frame ticket. */
export type TerminalClientControlFrame = TerminalClientControlMessage | { type: 'auth'; ticket: string }

export type TerminalConnectionPhase =
  | 'idle'
  | 'connecting'
  | 'authenticating'
  | 'connected'
  | 'reconnecting'
  | 'closed'
  | 'error'

/**
 * Browser display projection of the backend built-in presets (`terminal/presets.ts` →
 * `BUILTIN_TERMINAL_PRESETS`, which additionally carries the private launch command/args and feeds
 * CLI/agent `presets_list`, auto-generated titles, and the static items of `preset_models`).
 * The public `presets` doc only carries custom overrides, so the browser owns this runtime copy.
 * Deliberate display deltas (locked by the contract test in `terminal-client.test.tsx`):
 * - `agy` / `codex` carry browser display names (`Antigravity (agy)`, `Codex CLI`);
 * - `claude` omits the alias models and `codex` lists `gpt-5.3-codex` instead of `gpt-5.4-mini` / `o4-mini`.
 * Never add `command` / `args` / `env` here: this table ships inside the browser bundle.
 */
export const BUILTIN_DEFAULT_PRESETS: readonly TerminalPreset[] = [
  { id: 'shell', name: 'Shell', icon: 'terminal', statusStrategy: 'shell', builtin: true },
  {
    id: 'agy',
    name: 'Antigravity (agy)',
    icon: 'sparkles',
    probeBinary: 'agy',
    statusStrategy: 'agent-heuristic',
    blockedPatterns: ['Do you want to proceed?', '(y/n)', '[y/N]', '[Y/n]'],
    workingPatterns: ['esc to interrupt'],
    modelFlag: '--model',
    models: [
      { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
      { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
      { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
      { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
      { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
      { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
    ],
    builtin: true,
  },
  {
    id: 'claude',
    name: 'Claude Code',
    icon: 'bot',
    probeBinary: 'claude',
    statusStrategy: 'agent-hook',
    blockedPatterns: ['Do you want to proceed?', 'Yes, allow', 'Allow once', '(y/n)'],
    workingPatterns: ['esc to interrupt'],
    modelFlag: '--model',
    defaultModel: 'claude-sonnet-4-6',
    models: [
      { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
      { id: 'claude-opus-4-6', label: 'Claude Opus 4.6' },
      { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5' },
    ],
    builtin: true,
  },
  {
    id: 'codex',
    name: 'Codex CLI',
    icon: 'code',
    probeBinary: 'codex',
    statusStrategy: 'agent-heuristic',
    blockedPatterns: ['Allow command?', '(y/n)', '[y/N]'],
    workingPatterns: ['esc to interrupt'],
    modelFlag: '--model',
    defaultModel: 'gpt-5.4',
    models: [
      { id: 'gpt-5.4', label: 'GPT-5.4' },
      { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex' },
      { id: 'o3', label: 'o3' },
    ],
    builtin: true,
  },
]

export type KeybarVisibilityOverride = 'auto' | 'show' | 'hide'
export type TerminalThemeMode = 'follow' | 'light' | 'dark'

export function resolveEffectiveTerminalTheme(mode: TerminalThemeMode, hostTheme: 'light' | 'dark'): 'light' | 'dark' {
  return mode === 'follow' ? hostTheme : mode
}

export function nextTerminalThemeMode(prev: TerminalThemeMode): TerminalThemeMode {
  return prev === 'follow' ? 'light' : prev === 'light' ? 'dark' : 'follow'
}

// ---------------------------------------------------------------------------
// Defensive doc & payload parsers
// ---------------------------------------------------------------------------

const VALID_PROCESS_STATES = new Set<TerminalProcessState>(['starting', 'running', 'exited', 'offline', 'error'])
const VALID_SIGNAL_KINDS = new Set<TerminalAgentSignalKind>(['unknown', 'working', 'needs_attention', 'idle_hint'])
const VALID_SIGNAL_SOURCES = new Set<TerminalAgentSignalSource>([
  'none',
  'hook',
  'osc_bell',
  'tmux_meta',
  'output_heuristic',
])
const VALID_SIGNAL_CONFIDENCES = new Set<TerminalAgentSignalConfidence>(['high', 'medium', 'low'])
const VALID_STRATEGIES = new Set<TerminalStatusStrategy>(['shell', 'agent-hook', 'agent-heuristic'])

export function defaultAgentSignal(kind: TerminalAgentSignalKind = 'unknown'): TerminalAgentSignal {
  return { kind, source: 'none', confidence: 'low', updatedAt: 0 }
}

export function normalizeProcessState(value: unknown): TerminalProcessState {
  return typeof value === 'string' && VALID_PROCESS_STATES.has(value as TerminalProcessState)
    ? (value as TerminalProcessState)
    : 'offline'
}

export function normalizeSignalKind(value: unknown): TerminalAgentSignalKind {
  return typeof value === 'string' && VALID_SIGNAL_KINDS.has(value as TerminalAgentSignalKind)
    ? (value as TerminalAgentSignalKind)
    : 'unknown'
}

export function parseAgentSignal(raw: unknown): TerminalAgentSignal {
  const rec = asRecord(raw)
  if (!rec) return defaultAgentSignal()
  return {
    kind: normalizeSignalKind(rec['kind']),
    source: readEnum(rec, 'source', VALID_SIGNAL_SOURCES, 'none'),
    confidence: readEnum(rec, 'confidence', VALID_SIGNAL_CONFIDENCES, 'low'),
    ...opt('summary', readNonBlank(rec, 'summary')),
    updatedAt: readFiniteNum(rec, 'updatedAt', 0),
  }
}

export function parseSessionsDoc(raw: unknown): TerminalSession[] {
  return parseRecordList(raw, 'items', (item) => {
    const id = readTrimmed(item, 'id')
    const nodeId = readTrimmed(item, 'nodeId')
    if (!id || !nodeId) return undefined
    return {
      id,
      nodeId,
      cwd: readStr(item, 'cwd') ?? '',
      title: readNonBlank(item, 'title') ?? id,
      presetId: readNonBlank(item, 'presetId') ?? 'shell',
      tmuxSessionName: readStr(item, 'tmuxSessionName') ?? '',
      ownerId: readStr(item, 'ownerId') ?? '',
      generation: readFiniteNum(item, 'generation', 1),
      ...opt('requestId', readStr(item, 'requestId')),
      ...opt('conversationId', readSafeInt(item, 'conversationId')),
      createdAt: readFiniteNum(item, 'createdAt', 0),
      desiredState: item['desiredState'] === 'closing' ? 'closing' : 'open',
      ...opt('model', readTrimmed(item, 'model')),
    }
  })
}

/** Live `summary` doc projection the browser consumes: the discrete per-terminal map plus the attention counter. */
export interface TerminalSummarySnapshot {
  attentionCount: number
  byId: ReadonlyMap<string, TerminalSummaryEntry>
}

export function parseSummaryDoc(raw: unknown): TerminalSummarySnapshot {
  const rec = asRecord(raw)
  const byId = new Map<string, TerminalSummaryEntry>()
  if (!rec || !Array.isArray(rec['terminals'])) return { attentionCount: 0, byId }
  for (const entryRaw of rec['terminals']) {
    const entry = asRecord(entryRaw)
    if (!entry) continue
    const id = readStr(entry, 'id')
    if (id === undefined || id === '') continue
    const title = readStr(entry, 'title')
    byId.set(id, {
      id,
      ...(title !== undefined && title !== '' ? { title } : {}),
      processState: normalizeProcessState(entry['processState']),
      signalKind: normalizeSignalKind(entry['signalKind']),
      unreadAttention: entry['unreadAttention'] === true,
      attachedClients: readNonNegInt(entry, 'attachedClients', 0),
    })
  }
  return { attentionCount: readNonNegInt(rec, 'attentionCount', 0), byId }
}

function optionalStringList(rec: Record<string, unknown>, key: string): string[] | undefined {
  const raw = rec[key]
  if (!Array.isArray(raw)) return undefined
  const list = raw.filter((v): v is string => typeof v === 'string')
  return list.length > 0 ? list : undefined
}

function parsePresetModelOptions(raw: unknown): TerminalPresetModelOption[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: TerminalPresetModelOption[] = []
  for (const mRaw of raw) {
    const m = asRecord(mRaw)
    const id = m ? readTrimmed(m, 'id') : undefined
    if (m && id) out.push({ id, label: readTrimmed(m, 'label') ?? id })
  }
  return out.length > 0 ? out : undefined
}

/**
 * Effective browser presets: builtins (`BUILTIN_DEFAULT_PRESETS`, minus `hiddenBuiltinIds`) with the
 * public doc's custom items shallow-merged on top. The doc only carries overrides + hidden ids
 * (`savePresetInDoc`), so a partial override keeps the builtin's display fields.
 */
export function parsePresetsDoc(raw: unknown): TerminalPreset[] {
  const rec = asRecord(raw)
  const hidden = new Set<string>()
  const overrides = new Map<string, TerminalPreset>()
  if (rec) {
    if (Array.isArray(rec['hiddenBuiltinIds'])) {
      for (const id of rec['hiddenBuiltinIds']) if (typeof id === 'string') hidden.add(id)
    }
    for (const entryRaw of Array.isArray(rec['items']) ? rec['items'] : []) {
      const item = asRecord(entryRaw)
      if (!item) continue
      const id = readTrimmed(item, 'id')
      const name = readTrimmed(item, 'name')
      if (!id || !name) continue
      overrides.set(id, {
        id,
        name,
        ...opt('icon', readTrimmed(item, 'icon')),
        ...opt('probeBinary', readTrimmed(item, 'probeBinary')),
        ...opt('statusStrategy', readOptEnum(item, 'statusStrategy', VALID_STRATEGIES)),
        ...opt('blockedPatterns', optionalStringList(item, 'blockedPatterns')),
        ...opt('workingPatterns', optionalStringList(item, 'workingPatterns')),
        ...opt('modelFlag', readTrimmed(item, 'modelFlag')),
        ...opt('defaultModel', readTrimmed(item, 'defaultModel')),
        ...opt('models', parsePresetModelOptions(item['models'])),
        builtin: item['builtin'] === true,
      })
    }
  }
  const byId = new Map<string, TerminalPreset>()
  for (const builtin of BUILTIN_DEFAULT_PRESETS) if (!hidden.has(builtin.id)) byId.set(builtin.id, builtin)
  for (const [id, override] of overrides) byId.set(id, { ...byId.get(id), ...override })
  return Array.from(byId.values())
}

// ---------------------------------------------------------------------------
// Line-oriented text <-> structured helpers (shared by Create & Preset drawers)
// ---------------------------------------------------------------------------

export interface TerminalLineTextError {
  line: number
  raw: string
}

export type TerminalEnvTextParseResult =
  | { ok: true; env: Record<string, string> }
  | { ok: false; error: TerminalLineTextError }

export function parseEnvText(text: string): TerminalEnvTextParseResult {
  const env: Record<string, string> = {}
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!.trim()
    if (raw === '') continue
    const eq = raw.indexOf('=')
    const key = eq === -1 ? raw : raw.slice(0, eq).trim()
    if (eq === -1 || key === '') return { ok: false, error: { line: i + 1, raw } }
    env[key] = raw.slice(eq + 1).trim()
  }
  return { ok: true, env }
}

export type TerminalPresetModelsTextParseResult =
  | { ok: true; models: Array<{ id: string; label: string }> }
  | { ok: false; error: TerminalLineTextError }

export function parsePresetModelsText(text: string): TerminalPresetModelsTextParseResult {
  const models: Array<{ id: string; label: string }> = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!.trim()
    if (raw === '') continue
    const bar = raw.indexOf('|')
    const id = (bar === -1 ? raw : raw.slice(0, bar)).trim()
    if (id === '') return { ok: false, error: { line: i + 1, raw } }
    const label = bar === -1 ? id : raw.slice(bar + 1).trim()
    models.push({ id, label: label === '' ? id : label })
  }
  return { ok: true, models }
}

export function formatPresetModelsText(models: readonly TerminalPresetModelOption[] | undefined): string {
  return models ? models.map((m) => (m.label !== '' && m.label !== m.id ? `${m.id} | ${m.label}` : m.id)).join('\n') : ''
}

/** `probe_node` always returns `{ nodeId, online, capabilities, presets }` (output-schema validated server-side). */
export function parseProbeNodeResult(nodeId: string, raw: unknown): TerminalProbeNodeResult {
  const rec = asRecord(raw)
  const caps = asRecord(rec?.['capabilities'])
  if (!rec || !caps) {
    return {
      nodeId,
      online: false,
      capabilities: { platform: '', supported: false, backend: 'tmux', status: 'error', available: false },
      presets: [],
    }
  }
  const presets: TerminalProbePresetStatus[] = []
  for (const pRaw of Array.isArray(rec['presets']) ? rec['presets'] : []) {
    const p = asRecord(pRaw)
    const id = p ? readStr(p, 'id') : undefined
    if (p && id !== undefined) presets.push({ id, available: p['available'] === true })
  }
  // Fail closed on both identity fields. The contract enums are exactly `tmux | psmux` and
  // `ready | missing | incompatible | error`; anything else (unknown, missing, wrong type) is a probe
  // error and must never be silently relabelled — an unknown backend shown as "tmux ready" would be a
  // fabricated badge, and an unknown status promoted on the strength of `available` would unblock creation.
  // The backend placeholder only keeps the contract type; `supported` / `status` / `available` are forced
  // off so every consumer (create button, install actions, badges) treats the node as blocked.
  const rawBackend = caps['backend']
  const knownBackend = rawBackend === 'tmux' || rawBackend === 'psmux'
  const backend: TerminalProbeNodeResult['capabilities']['backend'] = rawBackend === 'psmux' ? 'psmux' : 'tmux'
  const rawStatus = caps['status']
  const knownStatus =
    rawStatus === 'ready' || rawStatus === 'missing' || rawStatus === 'incompatible' || rawStatus === 'error'
  // An unknown backend or an unsupported platform voids the reported status: the UI says "probe failed" /
  // "platform unsupported" instead of echoing a state (e.g. "missing" or "ready") that the node cannot be in.
  // The server never pairs an unsupported platform with `ready` / `available: true`, so this only ever
  // fires on malformed or future payloads — but it must still never surface as "tmux ready <version>".
  const supported = knownBackend && caps['supported'] === true
  const status: TerminalProbeNodeResult['capabilities']['status'] =
    supported && knownStatus ? rawStatus : 'error'
  // `available` is derived from `supported` + status (the server only pairs `ready` with `available: true`),
  // so a self-contradicting payload such as `{ status: 'missing', available: true }` can never unblock
  // creation, and neither can `{ supported: false, status: 'ready', available: true }`.
  const available = supported && status === 'ready' && caps['available'] === true
  return {
    nodeId: readStr(rec, 'nodeId') || nodeId,
    online: rec['online'] === true,
    capabilities: {
      platform: readStr(caps, 'platform') ?? '',
      supported,
      backend,
      status,
      available,
      ...opt('version', readStr(caps, 'version')),
      ...opt('arch', readTrimmed(caps, 'arch')),
      ...opt('buildCommit', readTrimmed(caps, 'buildCommit')),
      ...opt('buildDate', readTrimmed(caps, 'buildDate')),
      ...opt('defaultShell', readTrimmed(caps, 'defaultShell')),
      ...opt('managedBinDir', readTrimmed(caps, 'managedBinDir')),
      ...opt('installHint', readTrimmed(caps, 'installHint')),
      ...opt('errorCode', readTrimmed(caps, 'errorCode')),
      ...opt('errorMessage', readTrimmed(caps, 'errorMessage')),
    },
    presets,
  }
}

export function parsePresetModelsResult(presetId: string, raw: unknown): TerminalPresetModelsResult {
  const rec = asRecord(raw)
  if (!rec) return { presetId, supported: false, probed: false, items: [] }
  const items: TerminalPresetModelsResult['items'] = []
  const seen = new Set<string>()
  for (const entryRaw of Array.isArray(rec['items']) ? rec['items'] : []) {
    const entry = asRecord(entryRaw)
    const id = entry ? readTrimmed(entry, 'id') : undefined
    if (!entry || !id || seen.has(id)) continue
    seen.add(id)
    items.push({ id, label: readTrimmed(entry, 'label') ?? id, source: entry['source'] === 'cli' ? 'cli' : 'static' })
  }
  return {
    presetId: readTrimmed(rec, 'presetId') ?? presetId,
    supported: rec['supported'] === true || items.length > 0,
    ...opt('modelFlag', readTrimmed(rec, 'modelFlag')),
    ...opt('defaultModel', readTrimmed(rec, 'defaultModel')),
    probed: readBool(rec, 'probed', false),
    ...opt('probeReason', readTrimmed(rec, 'probeReason')),
    items,
  }
}

/**
 * One list assembly for every browser surface: live `summary` (SSE) wins over stale runtime details
 * for discrete state and runtime details fill the rest. `offline` follows the latest `list` runtime
 * detail's `nodeOnline` when present, else the caller's node slice (`local` counts as online).
 */
export function synthesizeTerminalList(
  sessions: readonly TerminalSession[],
  summaryById: ReadonlyMap<string, TerminalSummaryEntry>,
  runtimeById: ReadonlyMap<string, TerminalRuntimeDetail>,
  nodes: HostNodesSlice | undefined,
): TerminalListItem[] {
  const nodeMap = new Map<string, NodeInfo>((nodes ?? []).map((n) => [n.id, n]))
  return sessions
    .filter((s) => s.desiredState !== 'closing')
    .map((session) => {
      const summary = summaryById.get(session.id)
      const runtime = runtimeById.get(session.id)
      const node = nodeMap.get(session.nodeId)
      const nodeOnline = runtime?.nodeOnline ?? (node !== undefined ? node.online : session.nodeId === 'local')
      const processState: TerminalProcessState = !nodeOnline
        ? 'offline'
        : (summary?.processState ?? runtime?.processState ?? 'running')
      const signalKind = summary?.signalKind ?? runtime?.agentSignal?.kind ?? 'unknown'
      const agentSignal =
        runtime?.agentSignal !== undefined && runtime.agentSignal.kind === signalKind
          ? runtime.agentSignal
          : defaultAgentSignal(signalKind)
      return {
        ...session,
        processState,
        agentSignal,
        unreadAttention: summary?.unreadAttention ?? runtime?.unreadAttention ?? false,
        attachedClients: summary?.attachedClients ?? runtime?.attachedClients ?? 0,
        ...opt('foregroundCommand', runtime?.foregroundCommand),
        ...opt('activeProcess', runtime?.activeProcess),
        ...opt('paneTitle', runtime?.paneTitle),
        ...opt('cols', runtime?.cols),
        ...opt('rows', runtime?.rows),
        ...opt('exitCode', runtime?.exitCode),
        ...opt('lastActivityAt', runtime?.lastActivityAt),
        ...opt('errorMessage', runtime?.errorMessage),
        nodeOnline,
      }
    })
}

// ---------------------------------------------------------------------------
// Conversation-Aligned Status Presentation
// ---------------------------------------------------------------------------

export interface TerminalStatusPresentation {
  tone: StatusLightTone | null
  badgeTone?: BadgeTone
  badgeLabel?: string
  tooltip: string
}

export type TerminalStatusInput = Pick<
  TerminalListItem,
  'processState' | 'agentSignal' | 'unreadAttention' | 'exitCode' | 'errorMessage' | 'foregroundCommand'
>

export function resolveTerminalStatusPresentation(
  item: TerminalStatusInput,
  locale: HelmxLocale,
): TerminalStatusPresentation {
  const tr = (text: LocalizedText): string => resolveLocalizedText(text, locale)

  if (item.processState === 'starting') {
    const label = tr({ en: 'Starting', 'zh-CN': '启动中' })
    return { tone: 'working', badgeTone: 'accent', badgeLabel: label, tooltip: label }
  }
  if (item.processState === 'offline') {
    return {
      tone: 'idle',
      badgeTone: 'warn',
      badgeLabel: tr({ en: 'Offline', 'zh-CN': '离线' }),
      tooltip: tr({ en: 'Node offline', 'zh-CN': '节点离线' }),
    }
  }
  if (item.processState === 'error') {
    const label = tr({ en: 'Error', 'zh-CN': '错误' })
    return { tone: 'failed', badgeTone: 'err', badgeLabel: label, tooltip: item.errorMessage ? `${label}: ${item.errorMessage}` : label }
  }
  if (item.processState === 'exited') {
    const label = tr({ en: 'Exited', 'zh-CN': '已退出' })
    const hasExitCode = item.exitCode !== undefined && item.exitCode !== null
    const isErrorExit = hasExitCode && item.exitCode !== 0
    const tooltip = `${label}${hasExitCode ? ` (exit ${item.exitCode})` : ''}${item.agentSignal.summary ? ` · ${item.agentSignal.summary}` : ''}`
    return item.unreadAttention
      ? { tone: isErrorExit ? 'failed' : 'done', badgeTone: isErrorExit ? 'err' : 'ok', badgeLabel: label, tooltip }
      : { tone: null, tooltip }
  }

  const signal = item.agentSignal
  const sourceDetail = signal.source !== 'none' ? `${agentSignalSourceLabel(signal.source, locale)} (${signal.confidence})` : ''
  const joinDetails = (parts: ReadonlyArray<string | undefined>): string =>
    parts.filter((p): p is string => Boolean(p && p.trim() !== '')).join(' · ')

  if (signal.kind === 'needs_attention') {
    const label = tr({ en: 'Needs Attention', 'zh-CN': '待确认' })
    return { tone: 'blocked', badgeTone: 'warn', badgeLabel: label, tooltip: joinDetails([label, sourceDetail, signal.summary]) }
  }
  if (signal.kind === 'working') {
    const label = tr({ en: 'Working', 'zh-CN': '工作中' })
    return {
      tone: 'working',
      badgeTone: 'accent',
      badgeLabel: label,
      tooltip: joinDetails([label, sourceDetail, signal.summary ?? item.foregroundCommand]),
    }
  }
  if (item.unreadAttention) {
    const label = tr({ en: 'Done', 'zh-CN': '已完成' })
    return { tone: 'done', badgeTone: 'ok', badgeLabel: label, tooltip: joinDetails([label, signal.summary]) }
  }
  const idleLabel = tr({ en: 'Idle', 'zh-CN': '就绪' })
  return { tone: null, tooltip: item.foregroundCommand ? `${idleLabel} · ${item.foregroundCommand}` : idleLabel }
}

export function isPluginActive(
  plugins: ReadonlyArray<Pick<PluginSummary, 'id' | 'enabled' | 'status' | 'error'>>,
  pluginId: string,
): boolean {
  const match = plugins.find((p) => p.id === pluginId)
  return Boolean(match && match.enabled && (match.status === undefined || match.status === 'active') && match.error === undefined)
}

export function resolvePresetIcon(presetId: string, presets: readonly TerminalPreset[]): HelmxIconName {
  const match = presets.find((p) => p.id === presetId)
  if (match?.icon) return match.icon as HelmxIconName
  if (presetId === 'agy') return 'sparkles'
  if (presetId === 'claude') return 'bot'
  if (presetId === 'codex') return 'code'
  return 'terminal'
}

// ---------------------------------------------------------------------------
// URL target builders & persisted state validators
// ---------------------------------------------------------------------------

export type TerminalOverviewStatusFilter = 'all' | 'attention' | 'running' | 'unread' | 'idle' | 'exited'
export type TerminalScreenDrawerId = 'presets' | 'shortcuts' | 'shortcuts-create' | 'toolbar'

export function buildTerminalScreenTarget(params?: {
  id?: string
  node?: string
  cwd?: string
  preset?: string
  model?: string
  create?: boolean
  drawer?: TerminalScreenDrawerId
  presets?: boolean
  shortcuts?: boolean
  toolbar?: boolean
}): string {
  const base = `screen:${TERMINAL_PLUGIN_ID}/${TERMINAL_SCREEN_ID}`
  if (!params) return base
  const qs = new URLSearchParams()
  if (params.id) qs.set('id', params.id)
  if (params.node) qs.set('node', params.node)
  if (params.cwd) qs.set('cwd', params.cwd)
  if (params.preset) qs.set('preset', params.preset)
  if (params.model) qs.set('model', params.model)
  if (params.create) qs.set('create', '1')
  if (params.drawer) qs.set('drawer', params.drawer)
  if (params.presets) qs.set('presets', '1')
  if (params.shortcuts) qs.set('shortcuts', '1')
  if (params.toolbar) qs.set('toolbar', '1')
  const suffix = qs.toString()
  return suffix ? `${base}?${suffix}` : base
}

export function buildChangesSplitTarget(conversationId?: number, terminalId?: string): string {
  if (conversationId !== undefined && Number.isSafeInteger(conversationId) && conversationId > 0) {
    return `screen:builtin:changes/inspector?conv=${conversationId}`
  }
  if (terminalId !== undefined && terminalId.trim() !== '') {
    return `screen:builtin:changes/inspector?term=${encodeURIComponent(terminalId.trim())}`
  }
  return 'screen:builtin:changes/inspector'
}

const MAX_RECENT_CWDS_PER_NODE = 8

export function parsePersistedRecentCwds(raw: unknown): Record<string, string[]> | undefined {
  const rec = asRecord(raw)
  if (!rec) return undefined
  const out: Record<string, string[]> = {}
  for (const [nodeId, list] of Object.entries(rec)) {
    if (!Array.isArray(list)) continue
    const clean: string[] = []
    for (const item of list) {
      if (typeof item === 'string' && item.trim() !== '' && !clean.includes(item.trim())) {
        clean.push(item.trim())
        if (clean.length >= MAX_RECENT_CWDS_PER_NODE) break
      }
    }
    if (clean.length > 0) out[nodeId] = clean
  }
  return out
}

export function recordRecentCwd(
  prev: Readonly<Record<string, string[]>>,
  nodeId: string,
  cwd: string,
): Record<string, string[]> {
  const cleanNode = nodeId.trim()
  const cleanCwd = normalizeClientWorkspaceCwd(cwd)
  if (cleanNode === '' || cleanCwd === '') return { ...prev }
  const nextList = [cleanCwd, ...(prev[cleanNode] ?? []).filter((item) => normalizeClientWorkspaceCwd(item) !== cleanCwd)].slice(
    0,
    MAX_RECENT_CWDS_PER_NODE,
  )
  return { ...prev, [cleanNode]: nextList }
}

// ---------------------------------------------------------------------------
// Cross-OS workspace path helpers (mirror `presets.ts` `normalizeWorkspaceCwd` /
// `extractTerminalFolderName` so browser chips and titles agree with the server)
// ---------------------------------------------------------------------------

const WINDOWS_DRIVE_ONLY_RE = /^[a-zA-Z]:$/
const WINDOWS_DRIVE_ROOT_RE = /^[a-zA-Z]:\\$/
/** `\\server\share[\...]`: exactly two leading separators, non-empty server and share. */
const WINDOWS_UNC_ABSOLUTE_RE = /^\\\\[^\\/?#]+\\[^\\/?#]+(?:\\|$)/
const WINDOWS_UNC_SHARE_ROOT_RE = /^\\\\[^\\/?#]+\\[^\\/?#]+\\$/

/** Only Windows drive (`C:\` / `C:/`) and UNC (`\\server\share`) shapes treat `\` as a separator. */
function hasWindowsPathShape(p: string): boolean {
  return p.startsWith('\\\\') || /^[a-zA-Z]:[\\/]/.test(p)
}

function isWindowsRootPath(p: string): boolean {
  return p === '\\' || p === '\\\\' || WINDOWS_DRIVE_ROOT_RE.test(p) || WINDOWS_UNC_SHARE_ROOT_RE.test(p)
}

/**
 * Trim whitespace and strip redundant trailing separators while keeping every root intact
 * (`/`, `C:\`, `\\server\share\`). POSIX names keep a literal `\` (`proj\` is a sibling of `proj`);
 * Windows accepts `/` and `\` interchangeably.
 */
export function normalizeClientWorkspaceCwd(rawCwd: string): string {
  const trimmed = rawCwd.trim()
  const isWin = hasWindowsPathShape(trimmed)
  const isSep = isWin ? (ch: string): boolean => ch === '/' || ch === '\\' : (ch: string): boolean => ch === '/'
  // `C:\` and `\\server\share\` are complete roots: stripping their separator would turn them into
  // drive-relative / server-only fragments that no longer denote a directory.
  if (trimmed.length <= 1 || (isWin && isWindowsRootPath(trimmed)) || trimmed === '/') return trimmed
  let end = trimmed.length
  while (end > 1 && isSep(trimmed[end - 1]!)) end -= 1
  const stripped = trimmed.slice(0, end)
  if (end === trimmed.length) return stripped
  // Redundant trailing separators were removed: `C:\\\\` is still the drive root and
  // `\\\\srv\\share\\\\` still the share root (a bare `C:` without any separator stays drive-relative).
  // Both checks run on the original spelling (never on a `/` -> `\\` rewrite): a POSIX `//server/share/`
  // or a mixed-separator `\\srv/share/` is not a backslash UNC root, exactly like the server.
  if (WINDOWS_DRIVE_ONLY_RE.test(stripped)) return `${stripped}\\`
  // A UNC path whose body is exactly `server\share` (one separator after the leading `\\`) is the share root.
  if (WINDOWS_UNC_ABSOLUTE_RE.test(stripped) && stripped.slice(2).split('\\').length === 2) {
    return `${stripped}\\`
  }
  return stripped
}

export function extractClientFolderName(cwd: string): string {
  const normalized = normalizeClientWorkspaceCwd(cwd)
  const parts = normalized.split(hasWindowsPathShape(normalized) ? /[\\/]/ : '/').filter(Boolean)
  let leaf = parts.pop() ?? normalized
  // `C:\` splits to `['C:']`; restore the separator so the label shows a real root, not a drive-relative fragment.
  if (WINDOWS_DRIVE_ONLY_RE.test(leaf) && normalized.endsWith('\\')) leaf = `${leaf}\\`
  return leaf || normalized || '/'
}

export function extractClientParentAndFolder(cwd: string): string {
  const normalized = normalizeClientWorkspaceCwd(cwd)
  const isWin = hasWindowsPathShape(normalized)
  const sep = isWin ? '\\' : '/'
  const parts = normalized.split(isWin ? /[\\/]/ : '/').filter(Boolean)
  if (parts.length >= 2) {
    // `\\srv\share\sub` collapses to `share\sub` (the server is already in the `@ node` suffix).
    const parent = parts[parts.length - 2]!
    const folder = parts[parts.length - 1]!
    return `${parent}${sep}${folder}`
  }
  return parts.pop() || normalized || '/'
}

export function parsePersistedPresetId(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
}

export function parsePersistedModelByPreset(raw: unknown): Record<string, string> | undefined {
  const rec = asRecord(raw)
  if (!rec) return undefined
  const out: Record<string, string> = {}
  for (const [presetId, model] of Object.entries(rec)) {
    const cleanPreset = presetId.trim()
    if (cleanPreset !== '' && typeof model === 'string') {
      out[cleanPreset] = model.trim()
    }
  }
  return out
}

const VALID_WORKSPACE_SOURCES = new Set<'terminal' | 'profile'>([
  'terminal',
  'profile',
])

export function parseRecentWorkspacesResult(raw: unknown): TerminalRecentWorkspaceItem[] {
  return parseRecordList(raw, 'items', (item) => {
    const nodeId = readTrimmed(item, 'nodeId')
    const rawCwd = readStr(item, 'cwd')
    const cwd = rawCwd !== undefined ? normalizeClientWorkspaceCwd(rawCwd) : ''
    if (!nodeId || cwd === '') return undefined
    const sources = (Array.isArray(item['sources']) ? item['sources'] : []).filter(
      (s): s is 'terminal' | 'profile' =>
        typeof s === 'string' && VALID_WORKSPACE_SOURCES.has(s as 'terminal' | 'profile'),
    )
    return {
      nodeId,
      cwd,
      folder: readTrimmed(item, 'folder') ?? extractClientFolderName(cwd),
      sources: sources.length > 0 ? sources : ['terminal'],
      lastUsedAt: readFiniteNum(item, 'lastUsedAt', 0),
      activeTerminalCount: Math.max(0, readFiniteNum(item, 'activeTerminalCount', 0)),
    }
  })
}

/**
 * Merge server-discovered workspaces (active terminals and profiles),
 * live `sessions` doc, and locally persisted `recent-cwds` into deduplicated quick-pick chips.
 * Prioritizes the currently selected node first, disambiguates duplicate folder basenames with
 * one parent segment, and appends `@ <node>` for projects on other nodes.
 */
export interface ProjectWorkspaceChip {
  key: string
  nodeId: string
  cwd: string
  label: string
  title: string
}

export function buildProjectWorkspaceSuggestions(params: {
  activeNodeId: string
  serverItems: readonly TerminalRecentWorkspaceItem[]
  sessions?: readonly TerminalSession[]
  recentCwds: Readonly<Record<string, string[]>>
  nodeNames: ReadonlyMap<string, string>
  limit?: number
}): ProjectWorkspaceChip[] {
  const maxItems = params.limit ?? 12
  interface Candidate {
    key: string
    nodeId: string
    cwd: string
    folder: string
    rank: number
    order: number
  }
  const byKey = new Map<string, Candidate>()
  let seq = 0

  const add = (nodeIdRaw: string, cwdRaw: string, rank: number): void => {
    const nodeId = nodeIdRaw.trim()
    const cwd = normalizeClientWorkspaceCwd(cwdRaw)
    if (nodeId === '' || cwd === '') return
    const key = `${nodeId}\0${cwd}`
    const existing = byKey.get(key)
    if (existing !== undefined) {
      if (rank > existing.rank) existing.rank = rank
      return
    }
    byKey.set(key, { key, nodeId, cwd, folder: extractClientFolderName(cwd), rank, order: seq++ })
  }

  // 1. Server recent workspaces (already recency-sorted across terminals, conversations, profiles)
  for (const item of params.serverItems) {
    add(item.nodeId, item.cwd, item.lastUsedAt > 0 ? item.lastUsedAt : 1)
  }
  // 2. Currently open sessions from live doc (covers immediate creations before server re-fetch)
  for (const session of params.sessions ?? []) {
    if (session.desiredState === 'closing') continue
    add(session.nodeId, session.cwd, session.createdAt > 0 ? session.createdAt : 1)
  }
  // 3. Locally recorded recent cwds (current node first, then others)
  const localCurrent = params.recentCwds[params.activeNodeId] ?? []
  for (let i = 0; i < localCurrent.length; i += 1) {
    add(params.activeNodeId, localCurrent[i]!, 0.5 - i * 0.001)
  }
  for (const [nId, dirs] of Object.entries(params.recentCwds)) {
    if (nId === params.activeNodeId) continue
    for (let i = 0; i < dirs.length; i += 1) {
      add(nId, dirs[i]!, 0.2 - i * 0.001)
    }
  }

  const ordered = Array.from(byKey.values())
    .sort((a, b) => {
      const aMatch = a.nodeId === params.activeNodeId ? 0 : 1
      const bMatch = b.nodeId === params.activeNodeId ? 0 : 1
      if (aMatch !== bMatch) return aMatch - bMatch
      if (b.rank !== a.rank) return b.rank - a.rank
      return a.order - b.order
    })
    .slice(0, maxItems)

  // Disambiguate colliding folder basenames within the visible chip set.
  const folderCounts = new Map<string, number>()
  for (const item of ordered) {
    folderCounts.set(item.folder, (folderCounts.get(item.folder) ?? 0) + 1)
  }

  return ordered.map((item) => {
    const baseLabel =
      (folderCounts.get(item.folder) ?? 0) > 1
        ? extractClientParentAndFolder(item.cwd)
        : item.folder
    const nodeLabel = params.nodeNames.get(item.nodeId) ?? item.nodeId
    const label = item.nodeId !== params.activeNodeId ? `${baseLabel} @ ${nodeLabel}` : baseLabel
    return {
      key: item.key,
      nodeId: item.nodeId,
      cwd: item.cwd,
      label,
      title: `${nodeLabel} · ${item.cwd}`,
    }
  })
}

/** Concise runtime context hint for Workbench terminal dropdown options (replaces redundant presetId). */
export function resolveTerminalContextMeta(
  item: TerminalListItem,
  locale: HelmxLocale,
): string | undefined {
  const signalSummary = item.agentSignal.summary?.trim()
  if (signalSummary) return signalSummary
  const fgCmd = item.foregroundCommand?.trim()
  if (fgCmd) return fgCmd
  if (item.processState === 'exited') {
    if (item.exitCode !== undefined && item.exitCode !== null) return `exit ${item.exitCode}`
    return resolveLocalizedText({ en: 'Exited', 'zh-CN': '已退出' }, locale)
  }
  if (item.processState === 'offline') {
    return resolveLocalizedText({ en: 'Offline', 'zh-CN': '离线' }, locale)
  }
  if (item.processState === 'error') {
    return resolveLocalizedText({ en: 'Error', 'zh-CN': '错误' }, locale)
  }
  if (item.agentSignal.kind === 'needs_attention') {
    return resolveLocalizedText({ en: 'Attention', 'zh-CN': '待确认' }, locale)
  }
  return undefined
}

export function parsePersistedFontSize(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined
  const rounded = Math.round(raw)
  return rounded >= TERMINAL_MIN_FONT_SIZE && rounded <= TERMINAL_MAX_FONT_SIZE ? rounded : undefined
}

export function parsePersistedBoolean(raw: unknown): boolean | undefined {
  return typeof raw === 'boolean' ? raw : undefined
}

export function parsePersistedKeybarVisibility(raw: unknown): KeybarVisibilityOverride | undefined {
  return raw === 'auto' || raw === 'show' || raw === 'hide' ? raw : undefined
}

export function parsePersistedTerminalThemeMode(raw: unknown): TerminalThemeMode | undefined {
  return raw === 'follow' || raw === 'light' || raw === 'dark' ? raw : undefined
}

export function parsePersistedCollapsedNodes(raw: unknown): Record<string, boolean> | undefined {
  const rec = asRecord(raw)
  if (!rec) return undefined
  const out: Record<string, boolean> = {}
  for (const [k, v] of Object.entries(rec)) if (typeof v === 'boolean') out[k] = v
  return out
}

export function resolveTerminalRecencyTimestamp(
  item: Pick<TerminalListItem, 'lastActivityAt' | 'createdAt'>,
): number {
  return Math.max(item.lastActivityAt ?? 0, item.createdAt)
}

/**
 * Stable descending creation-time sort (matching Conversation sidebar & overview).
 * Deliberately does NOT sort by `lastActivityAt` so list items never jump around during activity.
 */
export function sortTerminalsByCreatedAt(
  items: readonly TerminalListItem[],
): TerminalListItem[] {
  return [...items].sort(
    (a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id),
  )
}

export function parseTerminalListRuntimeDetails(raw: unknown): TerminalRuntimeDetail[] {
  return parseRecordList(raw, 'items', (entry) => {
    const id = readTrimmed(entry, 'id')
    if (!id) return undefined
    const rawClients = readOptFiniteNum(entry, 'attachedClients')
    const exitCodeValid = entry['exitCode'] === null || (typeof entry['exitCode'] === 'number' && Number.isFinite(entry['exitCode']))
    return {
      id,
      processState: normalizeProcessState(entry['processState']),
      ...(entry['agentSignal'] !== undefined ? { agentSignal: parseAgentSignal(entry['agentSignal']) } : {}),
      ...opt('unreadAttention', readOptBool(entry, 'unreadAttention')),
      ...opt('attachedClients', rawClients !== undefined ? Math.max(0, Math.floor(rawClients)) : undefined),
      ...opt('foregroundCommand', readNonBlank(entry, 'foregroundCommand')),
      ...opt('activeProcess', readNonBlank(entry, 'activeProcess')),
      ...opt('paneTitle', readNonBlank(entry, 'paneTitle')),
      ...opt('cols', readOptFiniteNum(entry, 'cols')),
      ...opt('rows', readOptFiniteNum(entry, 'rows')),
      ...(exitCodeValid ? { exitCode: entry['exitCode'] as number | null } : {}),
      ...opt('lastActivityAt', readOptFiniteNum(entry, 'lastActivityAt')),
      ...opt('errorMessage', readNonBlank(entry, 'errorMessage')),
      ...opt('nodeOnline', readOptBool(entry, 'nodeOnline')),
    }
  })
}

export function formatRelativeActivityTime(ts: number | undefined, locale: HelmxLocale, now = Date.now()): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return ''
  const diffSec = Math.floor(Math.max(0, now - ts) / 1000)
  if (diffSec < 60) return resolveLocalizedText({ en: 'Just now', 'zh-CN': '刚刚' }, locale)
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return locale === 'zh-CN' ? `${diffMin} 分钟前` : `${diffMin}m ago`
  const diffHours = Math.floor(diffMin / 60)
  if (diffHours < 24) return locale === 'zh-CN' ? `${diffHours} 小时前` : `${diffHours}h ago`
  const diffDays = Math.floor(diffHours / 24)
  if (diffDays < 7) return locale === 'zh-CN' ? `${diffDays} 天前` : `${diffDays}d ago`
  return formatTime(ts)
}

export function formatScrollToBottomWithCount(count: number, locale: HelmxLocale): string {
  const safeCount = Math.max(1, Math.floor(count))
  return locale === 'zh-CN' ? `回到底部 (${safeCount} 条新输出)` : `Scroll to bottom (${safeCount} new)`
}

export function formatAttachedClientsCount(count: number, locale: HelmxLocale): string {
  const safeCount = Math.max(0, Math.floor(count))
  return locale === 'zh-CN' ? `${safeCount} 连接` : safeCount === 1 ? '1 client' : `${safeCount} clients`
}

export function formatTerminalFullTimestamp(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

export interface TerminalPopoverStatusDetail {
  text: string
  isWarn: boolean
}

export function resolveTerminalPopoverStatus(
  item: TerminalStatusInput,
  locale: HelmxLocale,
): TerminalPopoverStatusDetail {
  const tr = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  const summary = item.agentSignal.summary?.trim() ?? ''
  const summarySuffix = summary !== '' ? ` · ${summary}` : ''

  if (item.processState === 'offline') return { text: tr({ en: 'Node offline', 'zh-CN': '节点离线' }), isWarn: true }
  if (item.processState === 'error') {
    const base = processStateLabel('error', locale)
    const err = item.errorMessage?.trim() ?? ''
    return { text: err !== '' ? `${base}: ${err}` : base, isWarn: true }
  }
  if (item.processState === 'starting') return { text: processStateLabel('starting', locale), isWarn: false }
  if (item.processState === 'exited') {
    const exitSuffix = item.exitCode !== undefined && item.exitCode !== null ? ` (exit ${item.exitCode})` : ''
    return { text: `${processStateLabel('exited', locale)}${exitSuffix}${summarySuffix}`, isWarn: false }
  }
  if (item.agentSignal.kind === 'needs_attention') {
    return { text: `${tr({ en: 'Needs Attention', 'zh-CN': '待确认' })}${summarySuffix}`, isWarn: true }
  }
  if (item.agentSignal.kind === 'working') {
    return { text: `${tr({ en: 'Working', 'zh-CN': '工作中' })}${summarySuffix}`, isWarn: false }
  }
  return { text: `${processStateLabel('running', locale)}${summarySuffix}`, isWarn: false }
}

// ---------------------------------------------------------------------------
// Bilingual copy (ZERO Emoji)
// ---------------------------------------------------------------------------

export const TERMINAL_COPY = {
  screenTitle: { en: 'Terminals', 'zh-CN': '终端' },
  newTerminal: { en: 'New Terminal', 'zh-CN': '新建终端' },
  presets: { en: 'Presets', 'zh-CN': '预设' },
  managePresets: { en: 'Manage Presets', 'zh-CN': '管理预设' },
  searchTerminals: { en: 'Filter terminals...', 'zh-CN': '筛选终端...' },
  noTerminalsTitle: { en: 'No active terminals', 'zh-CN': '暂无活跃终端' },
  noTerminalsDesc: { en: 'Launch a persistent terminal on any online node: tmux on Linux, macOS or WSL2, psmux on native Windows.', 'zh-CN': '在任意在线节点上启动持久化终端：Linux / macOS / WSL2 使用 tmux，原生 Windows 使用 psmux。' },
  terminalNotFoundTitle: { en: 'Terminal not found or closed', 'zh-CN': '终端不存在或已关闭' },
  terminalNotFoundDesc: { en: 'This terminal instance is no longer active. Return to the overview or start a new terminal.', 'zh-CN': '该终端实例已不存在或已被关闭，可以返回终端总览或新建终端。' },
  backToOverview: { en: 'All Terminals', 'zh-CN': '终端总览' },
  closeTab: { en: 'Close Tab', 'zh-CN': '关闭标签' },
  selectTerminalTitle: { en: 'Select a terminal', 'zh-CN': '选择一个终端' },
  selectTerminalDesc: { en: 'Choose a terminal from the sidebar or create a new one.', 'zh-CN': '从侧栏选择终端，或新建一个持久化终端会话。' },
  loading: { en: 'Loading terminals...', 'zh-CN': '正在加载终端...' },
  localNode: { en: 'Local Node', 'zh-CN': '本机节点' },
  online: { en: 'Online', 'zh-CN': '在线' },
  offline: { en: 'Offline', 'zh-CN': '离线' },
  redraw: { en: 'Redraw', 'zh-CN': '刷新画面' },
  search: { en: 'Find', 'zh-CN': '查找' },
  searchPlaceholder: { en: 'Search terminal output...', 'zh-CN': '在终端输出中搜索...' },
  prevMatch: { en: 'Previous match', 'zh-CN': '上一处' },
  nextMatch: { en: 'Next match', 'zh-CN': '下一处' },
  selectText: { en: 'Select Text', 'zh-CN': '自由选区' },
  splitChanges: { en: 'Diff Split', 'zh-CN': '分屏 Diff' },
  openInRightSplit: { en: 'Open in right panel', 'zh-CN': '在右侧分屏打开' },
  restart: { en: 'Restart', 'zh-CN': '重启' },
  rename: { en: 'Rename', 'zh-CN': '重命名' },
  closeTerminal: { en: 'Close Terminal', 'zh-CN': '关闭终端' },
  confirmCloseTitle: { en: 'Close terminal?', 'zh-CN': '关闭终端？' },
  confirmCloseDesc: { en: 'This terminates the node-side multiplexer session and its running process.', 'zh-CN': '此操作将终止节点上的复用器会话及其运行中的进程。' },
  cancel: { en: 'Cancel', 'zh-CN': '取消' },
  create: { en: 'Create', 'zh-CN': '创建' },
  save: { en: 'Save', 'zh-CN': '保存' },
  delete: { en: 'Delete', 'zh-CN': '删除' },
  reconnectNow: { en: 'Retry', 'zh-CN': '重试' },
  nodeRestartingBanner: { en: 'Node restarting, process kept alive', 'zh-CN': '节点重启中，进程保持运行' },
  reconnectingBanner: { en: 'Reconnecting…', 'zh-CN': '正在重连…' },
  reconnectStalledBanner: { en: 'Connection interrupted', 'zh-CN': '连接中断' },
  connectingBanner: { en: 'Connecting…', 'zh-CN': '正在连接…' },
  connectionErrorBanner: { en: 'Terminal disconnected', 'zh-CN': '终端连接已断开' },
  exitedBanner: { en: 'Process exited', 'zh-CN': '进程已退出' },
  offlineBanner: { en: 'Node offline, will auto-reattach', 'zh-CN': '节点已离线，上线后自动恢复' },
  dismissStatusPill: { en: 'Dismiss status notice', 'zh-CN': '收起状态提示' },
  selectOverlayTitle: { en: 'Text Selection Mode', 'zh-CN': '自由选区模式' },
  selectOverlayHint: { en: 'Select text natively, copy, or send directly to Helmx.', 'zh-CN': '支持原生划选、复制或一键发送到 Helmx 对话。' },
  selectAll: { en: 'Select All', 'zh-CN': '全选' },
  copy: { en: 'Copy', 'zh-CN': '复制' },
  copied: { en: 'Copied', 'zh-CN': '已复制' },
  askHelmx: { en: 'Ask Helmx', 'zh-CN': '问 Helmx' },
  exitSelectMode: { en: 'Exit selection mode', 'zh-CN': '退出选区模式' },
  emptyOutput: { en: '(No terminal output yet)', 'zh-CN': '（暂无终端输出）' },
  fontSize: { en: 'Font Size', 'zh-CN': '字体大小' },
  fontSizeIncrease: { en: 'Increase Font Size', 'zh-CN': '放大字体' },
  fontSizeDecrease: { en: 'Decrease Font Size', 'zh-CN': '缩小字体' },
  fontSizeReset: { en: 'Reset Font Size', 'zh-CN': '重置字号' },
  showBottomKeybar: { en: 'Show Bottom Keybar', 'zh-CN': '显示底部按键栏' },
  scrollToBottom: { en: 'Scroll to bottom', 'zh-CN': '回到底部' },
  virtualKeyboard: { en: 'Virtual Keyboard', 'zh-CN': '内置键盘' },
  customizeKeys: { en: 'Customize Keys', 'zh-CN': '自定义按键' },
  resetKeys: { en: 'Reset Defaults', 'zh-CN': '恢复默认' },
  addKey: { en: 'Add Key', 'zh-CN': '添加按键' },
  keyLabel: { en: 'Label', 'zh-CN': '按键标签' },
  keySequence: { en: 'Sequence', 'zh-CN': '发送序列' },
  fieldNode: { en: 'Compute Node', 'zh-CN': '计算节点' },
  fieldNodePlaceholder: { en: 'Select a node', 'zh-CN': '选择计算节点' },
  fieldCwd: { en: 'Working Directory', 'zh-CN': '工作目录' },
  fieldCwdPlaceholder: { en: '/path/to/workspace', 'zh-CN': '/path/to/workspace' },
  fieldCwdPlaceholderWindows: { en: 'C:\\workspace\\project', 'zh-CN': 'C:\\workspace\\project' },
  fieldCwdHintWindows: { en: 'Absolute drive (C:\\...) or UNC (\\\\server\\share\\...) path; psmux never resolves relative paths.', 'zh-CN': '须为绝对盘符路径（C:\\...）或 UNC 路径（\\\\server\\share\\...），psmux 不会解析相对路径。' },
  fieldCwdHintPosix: { en: 'Absolute path on the node; the directory must already exist.', 'zh-CN': '节点上的绝对路径，目录必须已存在。' },
  fieldPreset: { en: 'Preset', 'zh-CN': '启动预设' },
  fieldTitle: { en: 'Title (optional)', 'zh-CN': '标题（可选）' },
  fieldTitlePlaceholder: { en: 'Auto-generated from preset and folder', 'zh-CN': '留空则按预设与目录自动命名' },
  fieldEnv: { en: 'Startup Environment Variables (optional)', 'zh-CN': '启动环境变量（可选）' },
  fieldEnvPlaceholder: { en: 'KEY=VALUE, one per line', 'zh-CN': 'KEY=VALUE，每行一条' },
  fieldEnvHint: { en: 'Non-secret variables only. Never enter tokens, passwords, or keys: values are persisted in plain text with the preset or terminal record and appear in action results.', 'zh-CN': '仅填写非机密变量，不要放 Token、密码、Key 等机密信息：这些值会随预设或终端记录明文持久化，并出现在动作返回值中。' },
  fieldEnvInvalid: { en: 'Invalid environment variable line, expected KEY=VALUE', 'zh-CN': '环境变量格式错误，每行需为 KEY=VALUE' },
  probingNode: { en: 'Probing node multiplexer & CLI availability...', 'zh-CN': '正在探测节点复用器与 CLI 可用性...' },
  nodeUnsupported: { en: 'This node does not support persistent terminals (POSIX with tmux >= 3.0, or native Windows with psmux >= 3.4.1 / approved 3.4.0 build).', 'zh-CN': '该节点不支持持久终端（需要装有 tmux >= 3.0 的 Linux / macOS / WSL2 节点，或装有 psmux >= 3.4.1 / 白名单 3.4.0 构建的原生 Windows 节点）。' },
  backendTmux: { en: 'tmux', 'zh-CN': 'tmux' },
  backendPsmux: { en: 'psmux', 'zh-CN': 'psmux' },
  backendReady: { en: 'ready', 'zh-CN': '就绪' },
  backendMissing: { en: 'not installed', 'zh-CN': '未安装' },
  backendIncompatible: { en: 'version not approved', 'zh-CN': '版本不符合要求' },
  backendProbeError: { en: 'probe failed', 'zh-CN': '探测失败' },
  backendBuildCommit: { en: 'Commit', 'zh-CN': 'Commit' },
  backendDefaultShell: { en: 'Shell', 'zh-CN': '默认 Shell' },
  backendArch: { en: 'Arch', 'zh-CN': '架构' },
  installBlockedTitle: { en: 'Terminal backend unavailable', 'zh-CN': '终端后端不可用' },
  installBlockedDescPsmux: { en: 'Install an approved psmux build on this Windows node to create persistent terminals here.', 'zh-CN': '需要在该 Windows 节点上安装白名单 psmux 构建后，才能在此创建持久终端。' },
  installBlockedDescTmux: { en: 'Install tmux >= 3.0 on this node to create persistent terminals here.', 'zh-CN': '需要在该节点上安装 tmux >= 3.0 后，才能在此创建持久终端。' },
  askAssistantInstall: { en: 'Ask assistant to install', 'zh-CN': '让助理安装' },
  copyInstallGuide: { en: 'Copy install guide', 'zh-CN': '复制安装指引' },
  installGuideCopied: { en: 'Install guide copied', 'zh-CN': '已复制安装指引' },
  installGuideCopyFailed: { en: 'Copy failed; use the install guide button again or paste manually.', 'zh-CN': '复制失败，请重试或手动粘贴安装指引。' },
  presetInstalled: { en: 'Installed', 'zh-CN': '已安装' },
  presetNotFound: { en: 'Not found', 'zh-CN': '未安装' },
  presetId: { en: 'Preset ID', 'zh-CN': '预设 ID' },
  presetName: { en: 'Display Name', 'zh-CN': '显示名称' },
  presetCommand: { en: 'Command', 'zh-CN': '执行命令' },
  presetArgs: { en: 'Arguments (one per line)', 'zh-CN': '参数（每行一个，严格 argv）' },
  presetLaunchKeep: { en: 'Command / arguments are stored privately and not echoed back. Leave blank to keep the existing launch configuration; enter a value to replace it.', 'zh-CN': '执行命令与参数私有存储、不会回显。留空将保留现有启动配置；填写则替换。' },
  presetProbeBinary: { en: 'Probe Binary (PATH)', 'zh-CN': '探测二进制名（PATH）' },
  presetStrategy: { en: 'Status Strategy', 'zh-CN': '状态观测策略' },
  presetBlockedPatterns: { en: 'Blocked Patterns (one per line)', 'zh-CN': '阻塞特征词（每行一个）' },
  presetWorkingPatterns: { en: 'Working Patterns (one per line)', 'zh-CN': '工作特征词（每行一个）' },
  presetWorkingPatternsHint: { en: 'Bottom-pane substrings (3..120 chars) that mark this preset as working (hot-applied to running terminals).', 'zh-CN': '底部状态区命中即判定为工作中（3..120 字符纯子串，保存后对运行中终端立即生效）。' },
  newPreset: { en: 'New Preset', 'zh-CN': '新增预设' },
  editPreset: { en: 'Edit Preset', 'zh-CN': '编辑预设' },
  builtinTag: { en: 'Built-in', 'zh-CN': '内置' },
  customTag: { en: 'Custom', 'zh-CN': '自定义' },
  unreadBadge: { en: 'Unread', 'zh-CN': '未读' },
  workbenchEmpty: { en: 'No terminals in this workspace yet.', 'zh-CN': '当前工作区暂无关联终端。' },
  quickLaunch: { en: 'Quick Launch', 'zh-CN': '快速启动' },
  openFullScreen: { en: 'Open Full Screen', 'zh-CN': '全屏打开' },
  nodeSlotTitle: { en: 'Persistent Terminals', 'zh-CN': '持久终端' },
  nodeSlotNew: { en: 'New Terminal Here', 'zh-CN': '在此节点新建终端' },
  nodeSlotEmpty: { en: 'No terminals on this node.', 'zh-CN': '该节点暂无持久终端。' },
  nodeSlotManage: { en: 'Open Workspace', 'zh-CN': '打开终端工作区' },
  settingsTitle: { en: 'Terminal Settings', 'zh-CN': '持久终端设置' },
  settingsNote: { en: 'Persistent terminals run inside Hub-isolated multiplexer servers (tmux on POSIX nodes, psmux on native Windows) and survive browser close and node restarts.', 'zh-CN': '持久终端运行在按 Hub 实例隔离的节点复用器服务中（POSIX 节点使用 tmux，原生 Windows 使用 psmux），关浏览器或节点重启升级均持续保活。' },
  kvActiveTerminals: { en: 'Open Terminals', 'zh-CN': '打开的终端' },
  kvAttentionCount: { en: 'Needs Attention', 'zh-CN': '待关注/确认' },
  kvWorkingCount: { en: 'Working', 'zh-CN': '运行中' },
  kvPresetsCount: { en: 'Presets', 'zh-CN': '可用预设' },
  reprobe: { en: 'Re-probe', 'zh-CN': '重新探测' },
  tmuxReady: { en: 'tmux ready', 'zh-CN': 'tmux 就绪' },
  tmuxUnavailable: { en: 'tmux unavailable', 'zh-CN': 'tmux 不可用' },
  psmuxReady: { en: 'psmux ready', 'zh-CN': 'psmux 就绪' },
  psmuxUnavailable: { en: 'psmux unavailable', 'zh-CN': 'psmux 不可用' },
  platformUnsupported: { en: 'Platform unsupported', 'zh-CN': '平台不支持' },
  scrollBottom: { en: 'Bottom', 'zh-CN': '回底' },
  moreActions: { en: 'More actions', 'zh-CN': '更多操作' },
  renamePlaceholder: { en: 'Enter terminal title', 'zh-CN': '输入终端标题' },
  fieldModel: { en: 'Model', 'zh-CN': '启动模型' },
  modelDefault: { en: 'CLI Default', 'zh-CN': '使用 CLI 默认模型' },
  modelCustom: { en: 'Custom model...', 'zh-CN': '自定义模型...' },
  modelCustomPlaceholder: { en: 'Enter model ID (e.g. gemini-3-pro)', 'zh-CN': '输入模型 ID（如 gemini-3-pro）' },
  modelSearchPlaceholder: { en: 'Filter models...', 'zh-CN': '筛选模型...' },
  refreshModels: { en: 'Refresh model list', 'zh-CN': '刷新模型列表' },
  loadingModels: { en: 'Probing available CLI models...', 'zh-CN': '正在探测节点可用模型...' },
  modelsStaticFallback: { en: 'Showing curated defaults', 'zh-CN': '当前展示预设推荐列表' },
  modelsLiveSource: { en: 'CLI', 'zh-CN': '实时' },
  modelsStaticSource: { en: 'Preset', 'zh-CN': '预设' },
  presetModelFlag: { en: 'Model Flag', 'zh-CN': '模型参数名' },
  presetDefaultModel: { en: 'Default Model', 'zh-CN': '默认模型' },
  presetEnv: { en: 'Environment Variables (one per line)', 'zh-CN': '环境变量（每行一条）' },
  presetModels: { en: 'Model List (one per line)', 'zh-CN': '模型列表（每行一条）' },
  presetModelsPlaceholder: { en: 'model-id | Display name', 'zh-CN': 'model-id | 显示名' },
  presetModelsHint: { en: 'Fallback recommendations used when CLI probing fails or the node is offline. Only effective when Model Flag is set.', 'zh-CN': 'CLI 探测失败或节点离线时使用的回退推荐列表；需填写「模型参数名」后才生效。' },
  presetModelsInvalid: { en: 'Invalid model list line, expected model-id or model-id | Display name', 'zh-CN': '模型列表格式错误，每行需为 model-id 或 model-id | 显示名' },
  extractLinks: { en: 'Links', 'zh-CN': '提取链接' },
  extractedLinksTitle: { en: 'Extracted Links', 'zh-CN': '终端链接' },
  filterLinksPlaceholder: { en: 'Filter URLs or hosts...', 'zh-CN': '筛选域名或链接...' },
  noLinksTitle: { en: 'No links found', 'zh-CN': '未检测到链接' },
  noLinksDesc: { en: 'HTTP, HTTPS, WS, and WSS URLs printed in this terminal appear here, including soft-wrapped multi-line links.', 'zh-CN': '终端输出中的 HTTP/HTTPS/WS/WSS 链接会在此自动汇集，并支持跨行软折行拼接。' },
  noMatchingLinks: { en: 'No matching links', 'zh-CN': '没有匹配的链接' },
  copyAllLinks: { en: 'Copy All', 'zh-CN': '复制全部' },
  copiedAllLinks: { en: 'Copied All', 'zh-CN': '已复制全部' },
  openLink: { en: 'Open', 'zh-CN': '打开' },
  refreshLinks: { en: 'Rescan terminal output', 'zh-CN': '重新扫描终端输出' },
  portForward: { en: 'Port Forward', 'zh-CN': '一键端口转发' },
  portForwardCreated: { en: 'Port forward active on 127.0.0.1', 'zh-CN': '端口转发已就绪：127.0.0.1' },
  portForwardConflict: { en: 'Port forward could not be created directly; opened Port Forward manager.', 'zh-CN': '端口转发创建冲突或受限，已打开端口转发管理页。' },
  copyOnSelect: { en: 'Copy on Select', 'zh-CN': '划词自动复制' },
  copyOnSelectHint: { en: 'Automatically copy selected text when dragging in the terminal.', 'zh-CN': '在终端拖选文本松手后自动复制到剪贴板。' },
  pasteInsecureHint: { en: 'Clipboard read requires HTTPS or localhost; use native paste.', 'zh-CN': '非安全上下文无法读取剪贴板，请使用系统粘贴。' },
  pasteDeniedHint: { en: 'Clipboard read permission denied; use native paste.', 'zh-CN': '剪贴板读取权限被拒绝，请使用系统粘贴。' },
  pasteAgentCtrlVInsecureHint: { en: 'On HTTP LAN, use Cmd+V or drag and drop files to upload.', 'zh-CN': '非 HTTPS 环境下请使用 Cmd+V 或拖放文件进行上传。' },
  attachmentUploading: { en: 'Uploading attachment...', 'zh-CN': '正在上传附件...' },
  attachmentUploadTooLarge: { en: 'Attachment exceeds the 50 MiB limit.', 'zh-CN': '附件大小超过 50 MiB 上限。' },
  attachmentUploadFailed: { en: 'Failed to upload attachment', 'zh-CN': '附件上传失败' },
  attachmentDropHint: { en: 'Drop files to upload and insert path', 'zh-CN': '松开以上传附件并插入路径' },
  attachmentDirectoryUnsupported: { en: 'Directories cannot be uploaded directly; please archive them first.', 'zh-CN': '暂不支持直接上传文件夹，请压缩后再上传。' },
  caseSensitive: { en: 'Match Case', 'zh-CN': '区分大小写' },
  regexMode: { en: 'Regular Expression', 'zh-CN': '正则表达式' },
  noMatches: { en: 'No matches', 'zh-CN': '无匹配' },
  invalidRegex: { en: 'Invalid regex', 'zh-CN': '正则无效' },
  allTerminals: { en: 'Terminal overview', 'zh-CN': '终端总览' },
  sidebarOverview: { en: 'Overview', 'zh-CN': '终端总览' },
  recentTerminals: { en: 'Recent Terminals', 'zh-CN': '最近使用的终端' },
  allNodes: { en: 'All nodes', 'zh-CN': '全部节点' },
  nodeFilterLabel: { en: 'Filter by node', 'zh-CN': '按节点筛选' },
  projectFilterAll: { en: 'All projects', 'zh-CN': '全部项目' },
  projectFilterLabel: { en: 'Filter by project', 'zh-CN': '按项目筛选' },
  noProject: { en: 'No project', 'zh-CN': '未指定目录' },
  groupByLabel: { en: 'Group by', 'zh-CN': '分组方式' },
  groupByStatus: { en: 'By status', 'zh-CN': '按状态' },
  groupByProject: { en: 'By project', 'zh-CN': '按项目' },
  groupByNode: { en: 'By node', 'zh-CN': '按节点' },
  sectionAttention: { en: 'Needs attention', 'zh-CN': '需处理' },
  sectionRunning: { en: 'Running', 'zh-CN': '进行中' },
  sectionUnread: { en: 'Unread', 'zh-CN': '最近完成' },
  sectionIdle: { en: 'Idle', 'zh-CN': '空闲' },
  sectionExited: { en: 'Exited', 'zh-CN': '已退出' },
  sidebarFilter: { en: 'Filter terminals', 'zh-CN': '筛选终端' },
  collapseFilters: { en: 'Hide filter', 'zh-CN': '收起筛选' },
  clearFilter: { en: 'Clear filter', 'zh-CN': '清空筛选' },
  projectSlotNew: { en: 'New terminal in this directory', 'zh-CN': '在此目录新建终端' },
  noMatchingTerminals: { en: 'No matching terminals', 'zh-CN': '没有匹配的终端' },
  noMatchingTerminalsHint: { en: 'Try adjusting the filters or clearing the search query.', 'zh-CN': '可尝试切换筛选条件或清空搜索关键词。' },
  resetFilters: { en: 'Reset Filters', 'zh-CN': '重置筛选' },
  portForwardShort: { en: 'Port Forward', 'zh-CN': '端口映射' },
  dismissLinkPrompt: { en: 'Dismiss link prompt', 'zh-CN': '关闭链接提示' },
  metaStatus: { en: 'Status', 'zh-CN': '状态' },
  metaTerminalId: { en: 'Terminal ID', 'zh-CN': '终端 ID' },
  metaNode: { en: 'Node', 'zh-CN': '节点' },
  metaCwd: { en: 'Working dir', 'zh-CN': '工作目录' },
  metaCwdNotSet: { en: 'Not set', 'zh-CN': '未设置' },
  metaPreset: { en: 'Preset', 'zh-CN': '预设' },
  metaModel: { en: 'Model', 'zh-CN': '模型' },
  metaForeground: { en: 'Foreground', 'zh-CN': '前台进程' },
  metaPaneTitle: { en: 'Pane title', 'zh-CN': '窗格标题' },
  metaSize: { en: 'Size', 'zh-CN': '尺寸' },
  metaTmuxSession: { en: 'Multiplexer session', 'zh-CN': '复用器会话' },
  metaClients: { en: 'Clients', 'zh-CN': '连接数' },
  metaConversation: { en: 'Conversation', 'zh-CN': '关联会话' },
  metaCreatedAt: { en: 'Created', 'zh-CN': '创建时间' },
  metaLastActivity: { en: 'Last activity', 'zh-CN': '最近活动' },
  allTerminalsOverview: { en: 'Terminal overview', 'zh-CN': '终端总览' },
  clearTerminal: { en: 'Clear Screen', 'zh-CN': '清空屏幕' },
  clearTerminalDone: { en: 'Screen and scrollback cleared', 'zh-CN': '已清空屏幕与历史回滚' },
  clearTerminalAlternateHint: { en: 'Alternate screen is active; redrawn display without clearing scrollback.', 'zh-CN': '当前处于全屏 TUI 模式，仅重绘画面未清空历史回滚。' },
  pruneExited: { en: 'Clean Exited', 'zh-CN': '清理已退出' },
  pruneExitedConfirmTitle: { en: 'Close all exited terminals?', 'zh-CN': '清理全部已退出终端？' },
  pruneExitedConfirmDesc: { en: 'This permanently destroys exited terminals, their multiplexer sessions and saved scrollback logs.', 'zh-CN': '此操作将永久销毁全部已退出终端的复用器会话及回滚日志。' },
  statusFilterAll: { en: 'All', 'zh-CN': '全部' },
  statusFilterAttention: { en: 'Needs attention', 'zh-CN': '需处理' },
  statusFilterRunning: { en: 'Running', 'zh-CN': '进行中' },
  statusFilterUnread: { en: 'Unread', 'zh-CN': '最近完成' },
  statusFilterIdle: { en: 'Idle', 'zh-CN': '空闲' },
  statusFilterExited: { en: 'Exited', 'zh-CN': '已退出' },
  recentDirectories: { en: 'Recent directories', 'zh-CN': '最近目录' },
  quickWorkspaces: { en: 'Projects & recent directories', 'zh-CN': '常用项目与最近目录' },
  duplicateTerminal: { en: 'Duplicate Terminal', 'zh-CN': '复制终端' },
  newFromTerminal: { en: 'New from this config...', 'zh-CN': '以此配置新建...' },
  workbenchThisWorkspace: { en: 'Current Workspace', 'zh-CN': '当前工作区' },
  workbenchOtherOnNode: { en: 'Other Terminals on Node', 'zh-CN': '同节点其他终端' },
  workbenchQuickLaunch: { en: 'Launch', 'zh-CN': '快启' },
  copyCwd: { en: 'Copy directory', 'zh-CN': '复制目录' },
  copyTmuxSession: { en: 'Copy multiplexer session', 'zh-CN': '复制复用器会话名' },
  copyTerminalId: { en: 'Copy terminal ID', 'zh-CN': '复制终端 ID' },
  nodeOffline: { en: 'Offline', 'zh-CN': '离线' },
  collapsedAttentionBadge: { en: 'Needs attention', 'zh-CN': '有待确认终端' },
  manageShortcuts: { en: 'Manage Shortcuts', 'zh-CN': '管理快捷键' },
  manageMobileToolbar: { en: 'Customize Mobile Toolbar', 'zh-CN': '自定义移动工具栏' },
  keybarPolicyLabel: { en: 'Bottom Keybar', 'zh-CN': '底部快捷按键栏' },
  keybarPolicyHint: { en: 'Auto shows on mobile/touch screens and hides on fine-pointer desktops.', 'zh-CN': '自动模式在移动端/触屏展示、桌面端隐藏；也可强制常显或隐藏。' },
  keybarPolicyAuto: { en: 'Auto', 'zh-CN': '自动' },
  keybarPolicyShow: { en: 'Always Show', 'zh-CN': '始终显示' },
  keybarPolicyHide: { en: 'Hide', 'zh-CN': '隐藏' },
  themeModeLabel: { en: 'Terminal Theme', 'zh-CN': '终端配色' },
  themeModeHint: { en: 'Follows the app light/dark theme by default, or pins the terminal canvas to light or dark.', 'zh-CN': '默认跟随界面浅色/深色主题，也可单独固定为浅色或深色画布。' },
  themeModeFollow: { en: 'Follow', 'zh-CN': '跟随界面' },
  themeModeLight: { en: 'Light', 'zh-CN': '浅色' },
  themeModeDark: { en: 'Dark', 'zh-CN': '深色' },
} as const satisfies Record<string, LocalizedText>

const PROCESS_STATE_LABELS: Record<TerminalProcessState, LocalizedText> = {
  starting: { en: 'Starting', 'zh-CN': '启动中' },
  running: { en: 'Running', 'zh-CN': '运行中' },
  exited: { en: 'Exited', 'zh-CN': '已退出' },
  offline: { en: 'Offline', 'zh-CN': '离线' },
  error: { en: 'Error', 'zh-CN': '异常' },
}

const AGENT_SOURCE_LABELS: Record<TerminalAgentSignalSource, LocalizedText> = {
  none: { en: 'None', 'zh-CN': '无信号' },
  hook: { en: 'CLI Hook', 'zh-CN': 'CLI Hook' },
  osc_bell: { en: 'OSC / Bell', 'zh-CN': '终端通知' },
  tmux_meta: { en: 'tmux Meta', 'zh-CN': 'tmux 元数据' },
  output_heuristic: { en: 'Heuristic', 'zh-CN': '输出启发式' },
}

export function processStateLabel(state: TerminalProcessState, locale: HelmxLocale): string {
  return resolveLocalizedText(PROCESS_STATE_LABELS[state], locale)
}

export function agentSignalSourceLabel(source: TerminalAgentSignalSource, locale: HelmxLocale): string {
  return resolveLocalizedText(AGENT_SOURCE_LABELS[source], locale)
}

export function formatErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message.trim() !== '') return err.message
  if (typeof err === 'string' && err.trim() !== '') return err
  return 'Unexpected error'
}

export function formatTmuxVersionBadge(version: string): string {
  const trimmed = version.trim()
  return /^tmux\b/i.test(trimmed) ? trimmed : `tmux ${trimmed}`
}

/** `psmux -V` prints `psmux 3.4.0 (<commit> <date>)`; keep the version only for the backend badge. */
export function formatPsmuxVersionBadge(version: string): string {
  const trimmed = version.trim()
  return /^psmux\b/i.test(trimmed) ? trimmed : `psmux ${trimmed}`
}

/** Short build commit for the backend badge (`bfa1503`); blank when the build did not report one. */
export function formatBackendCommitLabel(buildCommit: string | undefined): string | undefined {
  const trimmed = buildCommit?.trim() ?? ''
  return /^[0-9a-fA-F]{7,40}$/.test(trimmed) ? trimmed.slice(0, 7) : trimmed !== '' ? trimmed : undefined
}

/** File name of the default shell (`pwsh.exe` / `powershell.exe` / `/bin/zsh`), tolerating both separators. */
export function formatDefaultShellLabel(defaultShell: string | undefined): string | undefined {
  const trimmed = defaultShell?.trim() ?? ''
  if (trimmed === '') return undefined
  const slashIdx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed
}

/** Upstream commit the managed Windows build is locked to (single source: `multiplexer-adapter.ts`). */
export const PSMUX_APPROVED_COMMIT = 'bfa1503cda5f10b87d168af7f51c2f7564447c07'
export const PSMUX_APPROVED_SHORT_COMMIT = PSMUX_APPROVED_COMMIT.slice(0, 7)
/**
 * Commit of the upstream `v3.4.0` release tag. It predates the approved commit and fails the whitelist
 * gate (control-mode hangs, plaintext debug logs); named in the install guide so the assistant never
 * installs the official v3.4.0 release assets by mistake.
 */
export const PSMUX_REJECTED_UPSTREAM_SHORT_COMMIT = '20aa1d7'
export const PSMUX_EXECUTABLE_NAME = 'psmux.exe'

/**
 * Recommended on-node install location, mirroring the server's `recommendedManagedPsmuxPath`:
 * `<managedBinDir>\psmux-<commit>-<arch>\psmux.exe`. The image name must stay `psmux.exe` — psmux
 * looks its server up by image name, so a renamed binary starts a server it can never find again.
 */
export function buildManagedPsmuxInstallPath(
  managedBinDir: string | undefined,
  arch: string | undefined,
): string {
  const root = managedBinDir?.trim() || '<nodeDataDir>\\terminal\\bin'
  return `${root}\\psmux-${PSMUX_APPROVED_SHORT_COMMIT}-${arch?.trim() || 'x64'}\\${PSMUX_EXECUTABLE_NAME}`
}

/**
 * Structured, locale-aware install guide for a blocked backend. One builder feeds both the
 * "Ask assistant to install" standby prompt and the "Copy install guide" clipboard payload so the
 * agent and the human always receive the same instructions. The prompt is deliberately written in
 * English regardless of locale: it is consumed by the assistant on the target node.
 */
export function buildBackendInstallPrompt(
  probe: Pick<TerminalProbeNodeResult, 'nodeId'> & {
    capabilities: Pick<
      TerminalProbeNodeResult['capabilities'],
      'backend' | 'status' | 'version' | 'arch' | 'buildCommit' | 'errorMessage' | 'installHint' | 'managedBinDir'
    >
  },
): string {
  const { nodeId, capabilities } = probe
  const reason = capabilities.status === 'incompatible' ? 'incompatible' : 'missing'
  const diag = [
    capabilities.errorMessage?.trim(),
    capabilities.installHint?.trim(),
  ]
    .filter((s): s is string => s !== undefined && s !== '')
    .map((s) => `  - ${s}`)
    .join('\n')

  if (capabilities.backend === 'psmux') {
    const arch = capabilities.arch?.trim() || 'x64'
    const installPath = buildManagedPsmuxInstallPath(capabilities.managedBinDir, arch)
    const lines = [
      `Install the approved psmux build for Helmx builtin:terminal on node "${nodeId}" (native Windows${capabilities.arch ? `, ${arch}` : ''}).`,
      `Current probe status: ${reason}${capabilities.version ? ` (detected "${capabilities.version.trim()}")` : ''}.`,
      ...(diag !== '' ? ['Probe diagnostics:', diag] : []),
      '',
      'Requirements:',
      `1. psmux >= 3.4.1, or 3.4.0 built from the approved upstream commit ${PSMUX_APPROVED_COMMIT} (the probe whitelist gate enforces this).`,
      '2. There is currently NO official download for this approved build and NO pinned SHA256 manifest: upstream only publishes',
      `   v3.4.0 (${PSMUX_REJECTED_UPSTREAM_SHORT_COMMIT}, rejected by the gate) and the Helmx-hosted release + checksum manifest is not published yet.`,
      '   So the only verifiable source today is building from the locked commit yourself.',
      '   Do NOT install the upstream v3.4.0 release assets, winget or scoop packages: they are the rejected build and stay "incompatible".',
      `3. Build from a clean clone and verify the checked-out commit before building (\`-V\` embeds the git HEAD; a dirty or shallow tree hides it):`,
      '   git clone https://github.com/psmux/psmux.git && cd psmux',
      `   git checkout ${PSMUX_APPROVED_COMMIT}`,
      `   git rev-parse HEAD   # must print exactly ${PSMUX_APPROVED_COMMIT}`,
      '   cargo install --path . --locked',
      '   or in one step (still from a fresh clone so HEAD is the locked commit):',
      `   cargo install --git https://github.com/psmux/psmux.git --rev ${PSMUX_APPROVED_COMMIT}`,
      '4. Place the resulting psmux.exe in the managed directory on the node (create it if missing):',
      `   ${installPath}`,
      `   The file name MUST stay "${PSMUX_EXECUTABLE_NAME}" — do not rename it (psmux finds its server by image name).`,
      `5. Record the file hash for the report (Get-FileHash -Algorithm SHA256 "${installPath}"); it is informational only because no pinned manifest exists yet.`,
      '   If a Helmx-hosted release with a published SHA256 manifest becomes available, verify the download against that published hash instead of building.',
      '6. Do not set HELMX_PSMUX_PATH unless you intentionally override the lookup; it is fail-closed and must point at a file named exactly psmux.exe.',
      `7. Verify on the node: \`${installPath}\` -V must print a version >= 3.4.1, or 3.4.0 with commit ${PSMUX_APPROVED_SHORT_COMMIT}.`,
      `8. Re-run the probe from the Hub: helmx terminal probe --node-id ${nodeId} --refresh`,
      'Report the psmux -V output, the SHA256 you recorded and the probe result when done.',
    ]
    return lines.join('\n')
  }

  const lines = [
    `Install tmux for Helmx builtin:terminal on node "${nodeId}" (POSIX).`,
    `Current probe status: ${reason}${capabilities.version ? ` (detected "${capabilities.version.trim()}")` : ''}.`,
    ...(diag !== '' ? ['Probe diagnostics:', diag] : []),
    '',
    'Requirements: tmux >= 3.0 on the node PATH.',
    'Install with the node package manager, for example:',
    '  - Debian / Ubuntu: sudo apt update && sudo apt install -y tmux',
    '  - Fedora / RHEL: sudo dnf install -y tmux',
    '  - macOS: brew install tmux',
    '  - Arch: sudo pacman -S --needed tmux',
    'Verify with: tmux -V',
    `Then re-run the probe from the Hub: helmx terminal probe --node-id ${nodeId} --refresh`,
    'Report the tmux -V output and the probe result when done.',
  ]
  return lines.join('\n')
}

/** Default standby profile for one-click assistant install requests (`assistant`, else the first profile). */
export function resolveDefaultProfileId(profiles: ReadonlyArray<Pick<Profile, 'id'>> | undefined): string {
  return profiles?.find((p) => p.id === 'assistant')?.id ?? profiles?.[0]?.id ?? 'assistant'
}

/**
 * Whether the create form should present Windows path conventions for the selected node: the host
 * node slice `platform` wins, the probe's platform is the fallback, and a `psmux` backend is always
 * native Windows (POSIX nodes never run psmux).
 */
export function resolveIsWindowsNode(
  nodePlatform: string | undefined,
  probe: Pick<TerminalProbeNodeResult, 'capabilities'> | null | undefined,
): boolean {
  const platform = nodePlatform?.trim() || probe?.capabilities.platform?.trim()
  if (platform !== undefined && platform !== '') return platform === 'win32'
  return probe?.capabilities.backend === 'psmux'
}

/**
 * The node cannot host terminals right now. Requires an explicit `ready` status in addition to
 * `supported` / `available`, so a probe whose status is missing, incompatible or merely unknown can
 * never unblock creation even if some other path set `available: true`.
 */
export function isProbeBlocked(probe: Pick<TerminalProbeNodeResult, 'capabilities'>): boolean {
  const caps = probe.capabilities
  return !caps.supported || caps.status !== 'ready' || !caps.available
}

/** `missing` / `incompatible` are installable by an assistant; probe `error` and unsupported platforms are not. */
export function isProbeInstallable(probe: Pick<TerminalProbeNodeResult, 'capabilities'>): boolean {
  return (
    probe.capabilities.supported &&
    (probe.capabilities.status === 'missing' || probe.capabilities.status === 'incompatible')
  )
}

/** Label of a backend badge: `tmux 3.5a` / `psmux 3.4.0`, or the localized ready / blocked state. */
export function resolveBackendBadgeLabel(
  probe: Pick<TerminalProbeNodeResult, 'capabilities'>,
  locale: HelmxLocale,
): string {
  const caps = probe.capabilities
  const tr = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  // An unsupported platform is reported first, whatever a malformed payload may claim about status /
  // availability: never show a backend as ready on a node that cannot host terminals at all.
  if (!caps.supported) return tr(TERMINAL_COPY.platformUnsupported)
  if (caps.status === 'ready' && caps.available) {
    const version = caps.version?.trim()
    if (!version) return caps.backend === 'psmux' ? tr(TERMINAL_COPY.psmuxReady) : tr(TERMINAL_COPY.tmuxReady)
    return caps.backend === 'psmux' ? formatPsmuxVersionBadge(version) : formatTmuxVersionBadge(version)
  }
  if (caps.status === 'missing') return tr(TERMINAL_COPY.backendMissing)
  if (caps.status === 'incompatible') return tr(TERMINAL_COPY.backendIncompatible)
  return tr(TERMINAL_COPY.backendProbeError)
}

export function formatLineTextError(
  error: TerminalLineTextError,
  locale: HelmxLocale,
  head: LocalizedText,
): string {
  const where = locale === 'zh-CN' ? `第 ${error.line} 行` : `line ${error.line}`
  return `${resolveLocalizedText(head, locale)} (${where}): ${error.raw}`
}

export function formatEnvTextError(error: TerminalLineTextError, locale: HelmxLocale): string {
  return formatLineTextError(error, locale, TERMINAL_COPY.fieldEnvInvalid)
}
