/**
 * Client-side DTOs, WS channel protocol types, 3-axis status helpers,
 * persisted-state parsers, and bilingual UI copy for `builtin:terminal`.
 * Pure TypeScript module (no React components; Fast Refresh safe).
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
import type { HostNodesSlice, NodeInfo, PluginSummary } from '@helmx/protocol/browser'

// ---------------------------------------------------------------------------
// Plugin & doc constants
// ---------------------------------------------------------------------------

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

export function resolveTerminalFontSizeStorageKey(isMobile: boolean): string {
  return isMobile ? TERMINAL_MOBILE_FONT_SIZE_KEY : TERMINAL_DESKTOP_FONT_SIZE_KEY
}

// ---------------------------------------------------------------------------
// Core domain DTOs (mirrors design spec §3.1, §4.1, §4.2, §5.1)
// ---------------------------------------------------------------------------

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

export type TerminalPresetStatusStrategy = 'shell' | 'agent-hook' | 'agent-heuristic'

export interface TerminalAgentSignal {
  kind: TerminalAgentSignalKind
  source: TerminalAgentSignalSource
  confidence: TerminalAgentSignalConfidence
  summary?: string
  updatedAt: number
}

export interface TerminalSessionRecord {
  id: string
  nodeId: string
  cwd: string
  title: string
  presetId: string
  model?: string
  tmuxSessionName?: string
  ownerId?: string
  generation: number
  requestId?: string
  conversationId?: number
  createdAt: number
  desiredState: TerminalDesiredState
}

export interface TerminalSummaryEntry {
  id: string
  processState: TerminalProcessState
  signalKind: TerminalAgentSignalKind
  unreadAttention: boolean
  attachedClients: number
}

export interface TerminalSummaryDoc {
  attentionCount: number
  attentionTone: 'error' | 'warn' | 'accent' | 'ok' | 'neutral'
  hasWorking: boolean
  items: TerminalSummaryEntry[]
}

export interface TerminalRuntimeDetail {
  id: string
  processState: TerminalProcessState
  foregroundCommand?: string
  paneTitle?: string
  agentSignal?: TerminalAgentSignal
  unreadAttention?: boolean
  attachedClients?: number
  cols?: number
  rows?: number
  exitCode?: number | null
  lastActivityAt?: number
  error?: string
  errorMessage?: string
  nodeOnline?: boolean
}

export interface TerminalListItem extends TerminalSessionRecord {
  processState: TerminalProcessState
  agentSignal: TerminalAgentSignal
  unreadAttention: boolean
  attachedClients: number
  foregroundCommand?: string
  paneTitle?: string
  cols?: number
  rows?: number
  exitCode?: number | null
  lastActivityAt?: number
  error?: string
  nodeOnline: boolean
}

export interface TerminalPresetModelOption {
  id: string
  label: string
  source?: 'static' | 'cli'
}

export interface TerminalPreset {
  id: string
  name: string
  icon?: string
  probeBinary?: string
  statusStrategy?: TerminalPresetStatusStrategy
  blockedPatterns?: string[]
  workingPatterns?: string[]
  modelFlag?: string
  defaultModel?: string
  models?: TerminalPresetModelOption[]
  builtin?: boolean
}

export interface TerminalPresetModelsResult {
  presetId: string
  supported: boolean
  modelFlag?: string
  defaultModel?: string
  probed: boolean
  probeReason?: string
  items: Array<{ id: string; label: string; source: 'static' | 'cli' }>
}

export interface TerminalPresetsDoc {
  items: TerminalPreset[]
  hiddenBuiltinIds?: string[]
}

export interface NodeTmuxCapabilities {
  supported: boolean
  platform?: string
  tmuxAvailable: boolean
  tmuxVersion?: string
  reason?: string
  installHint?: string
  supportsExtendedKeys?: boolean
  supportsAllowPassthrough?: boolean
  supportsSubscription?: boolean
  supportsPauseAfter?: boolean
  supportsSendKeysHexUtf8?: boolean
}

export interface TerminalProbePresetStatus {
  id: string
  name?: string
  available: boolean
  probeBinary?: string
}

export interface TerminalProbeNodeResult {
  nodeId: string
  online?: boolean
  platform?: string
  supported: boolean
  tmuxAvailable: boolean
  tmuxVersion?: string
  reason?: string
  installHint?: string
  capabilities?: NodeTmuxCapabilities
  presets: TerminalProbePresetStatus[]
}

export interface TerminalCreateInput {
  nodeId: string
  cwd: string
  presetId?: string
  model?: string
  title?: string
  command?: string
  args?: string[]
  env?: Record<string, string>
  conversationId?: number
  requestId?: string
}

export interface TerminalCreateResult {
  item?: TerminalSessionRecord
  deduplicated?: boolean
  terminal?: TerminalSessionRecord
  id?: string
}

// ---------------------------------------------------------------------------
// WS Channel Protocol (Client <-> Server)
// ---------------------------------------------------------------------------

export interface TerminalResetFrame {
  type: 'reset'
  seq: number
  cols: number
  rows: number
  alternateOn: boolean
  cursorX: number
  cursorY: number
  cursorVisible: boolean
}

export interface TerminalStatusFrame {
  type: 'status'
  phase: 'reconnecting' | 'hydrating' | 'ready' | 'error'
  reason?: string
  message?: string
}

export interface TerminalRuntimeFrame {
  type: 'runtime'
  detail: TerminalRuntimeDetail
}

export type TerminalServerControlFrame =
  | { type: 'ok'; terminalId?: string }
  | TerminalResetFrame
  | TerminalStatusFrame
  | TerminalRuntimeFrame
  | { type: 'seq'; seq: number; sync?: boolean }
  | { type: 'desynced'; reason: string; seq: number }
  | { type: 'output'; seq: number; data?: string; encoding?: 'utf8' | 'base64' }
  | { type: 'error'; code?: string; message?: string }
  | { type: 'pong' }

export type TerminalClientControlFrame =
  | { type: 'auth'; ticket: string }
  | { type: 'data'; data: string }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'focus'; focused: boolean }
  | { type: 'redraw' }
  | { type: 'resync' }
  | { type: 'reconnect' }
  | { type: 'ping' }

export type TerminalConnectionPhase =
  | 'idle'
  | 'connecting'
  | 'authenticating'
  | 'connected'
  | 'reconnecting'
  | 'closed'
  | 'error'

// ---------------------------------------------------------------------------
// Built-in default presets (fallback before server presets doc loads)
// ---------------------------------------------------------------------------

export const BUILTIN_DEFAULT_PRESETS: readonly TerminalPreset[] = [
  {
    id: 'shell',
    name: 'Shell',
    icon: 'terminal',
    statusStrategy: 'shell',
    builtin: true,
  },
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
      { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', source: 'static' },
      { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)', source: 'static' },
      { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)', source: 'static' },
      { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)', source: 'static' },
      { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)', source: 'static' },
      { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)', source: 'static' },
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
      { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', source: 'static' },
      { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', source: 'static' },
      { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', source: 'static' },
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
      { id: 'gpt-5.4', label: 'GPT-5.4', source: 'static' },
      { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', source: 'static' },
      { id: 'o3', label: 'o3', source: 'static' },
    ],
    builtin: true,
  },
]

export const DEFAULT_FALLBACK_PRESETS: readonly TerminalPreset[] = BUILTIN_DEFAULT_PRESETS

export type KeybarVisibilityOverride = 'auto' | 'show' | 'hide'

export type TerminalThemeMode = 'follow' | 'light' | 'dark'

export function resolveEffectiveTerminalTheme(
  mode: TerminalThemeMode,
  hostTheme: 'light' | 'dark',
): 'light' | 'dark' {
  return mode === 'follow' ? hostTheme : mode
}

export function nextTerminalThemeMode(prev: TerminalThemeMode): TerminalThemeMode {
  if (prev === 'follow') return 'light'
  if (prev === 'light') return 'dark'
  return 'follow'
}

// ---------------------------------------------------------------------------
// Defensive doc & payload parsers
// ---------------------------------------------------------------------------

const VALID_PROCESS_STATES = new Set<TerminalProcessState>([
  'starting',
  'running',
  'exited',
  'offline',
  'error',
])

const VALID_SIGNAL_KINDS = new Set<TerminalAgentSignalKind>([
  'unknown',
  'working',
  'needs_attention',
  'idle_hint',
])

const VALID_SIGNAL_SOURCES = new Set<TerminalAgentSignalSource>([
  'none',
  'hook',
  'osc_bell',
  'tmux_meta',
  'output_heuristic',
])

const VALID_SIGNAL_CONFIDENCES = new Set<TerminalAgentSignalConfidence>([
  'high',
  'medium',
  'low',
])

export function defaultAgentSignal(kind: TerminalAgentSignalKind = 'unknown'): TerminalAgentSignal {
  return {
    kind,
    source: 'none',
    confidence: 'low',
    updatedAt: 0,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function normalizeProcessState(value: unknown): TerminalProcessState {
  if (typeof value === 'string' && VALID_PROCESS_STATES.has(value as TerminalProcessState)) {
    return value as TerminalProcessState
  }
  return 'offline'
}

export function normalizeSignalKind(value: unknown): TerminalAgentSignalKind {
  if (typeof value === 'string' && VALID_SIGNAL_KINDS.has(value as TerminalAgentSignalKind)) {
    return value as TerminalAgentSignalKind
  }
  return 'unknown'
}

export function parseAgentSignal(raw: unknown): TerminalAgentSignal {
  if (!isRecord(raw)) return defaultAgentSignal()
  const kind = normalizeSignalKind(raw['kind'])
  const source =
    typeof raw['source'] === 'string' && VALID_SIGNAL_SOURCES.has(raw['source'] as TerminalAgentSignalSource)
      ? (raw['source'] as TerminalAgentSignalSource)
      : 'none'
  const confidence =
    typeof raw['confidence'] === 'string' &&
    VALID_SIGNAL_CONFIDENCES.has(raw['confidence'] as TerminalAgentSignalConfidence)
      ? (raw['confidence'] as TerminalAgentSignalConfidence)
      : 'low'
  const summary = typeof raw['summary'] === 'string' && raw['summary'].trim() !== '' ? raw['summary'] : undefined
  const updatedAt = typeof raw['updatedAt'] === 'number' && Number.isFinite(raw['updatedAt']) ? raw['updatedAt'] : 0
  return {
    kind,
    source,
    confidence,
    ...(summary !== undefined ? { summary } : {}),
    updatedAt,
  }
}

export function parseSessionsDoc(raw: unknown): TerminalSessionRecord[] {
  if (!isRecord(raw) || !Array.isArray(raw['items'])) return []
  const out: TerminalSessionRecord[] = []
  for (const item of raw['items']) {
    if (!isRecord(item)) continue
    const id = typeof item['id'] === 'string' ? item['id'].trim() : ''
    const nodeId = typeof item['nodeId'] === 'string' ? item['nodeId'].trim() : ''
    if (id === '' || nodeId === '') continue
    out.push({
      id,
      nodeId,
      cwd: typeof item['cwd'] === 'string' ? item['cwd'] : '',
      title: typeof item['title'] === 'string' && item['title'].trim() !== '' ? item['title'] : id,
      presetId: typeof item['presetId'] === 'string' && item['presetId'].trim() !== '' ? item['presetId'] : 'shell',
      ...(typeof item['model'] === 'string' && item['model'].trim() !== '' ? { model: item['model'].trim() } : {}),
      ...(typeof item['tmuxSessionName'] === 'string' ? { tmuxSessionName: item['tmuxSessionName'] } : {}),
      ...(typeof item['ownerId'] === 'string' ? { ownerId: item['ownerId'] } : {}),
      generation: typeof item['generation'] === 'number' && Number.isFinite(item['generation']) ? item['generation'] : 1,
      ...(typeof item['requestId'] === 'string' ? { requestId: item['requestId'] } : {}),
      ...(typeof item['conversationId'] === 'number' && Number.isSafeInteger(item['conversationId'])
        ? { conversationId: item['conversationId'] }
        : {}),
      createdAt: typeof item['createdAt'] === 'number' && Number.isFinite(item['createdAt']) ? item['createdAt'] : 0,
      desiredState: item['desiredState'] === 'closing' ? 'closing' : 'open',
    })
  }
  return out
}

export function parseSummaryDoc(raw: unknown): {
  doc: TerminalSummaryDoc
  byId: ReadonlyMap<string, TerminalSummaryEntry>
} {
  const byId = new Map<string, TerminalSummaryEntry>()
  const items: TerminalSummaryEntry[] = []
  if (!isRecord(raw)) {
    return {
      doc: { attentionCount: 0, attentionTone: 'neutral', hasWorking: false, items },
      byId,
    }
  }
  const addEntry = (idHint: string, entry: unknown): void => {
    if (!isRecord(entry)) return
    const id = typeof entry['id'] === 'string' && entry['id'] !== '' ? entry['id'] : idHint
    if (id === '') return
    const parsed: TerminalSummaryEntry = {
      id,
      processState: normalizeProcessState(entry['processState']),
      signalKind: normalizeSignalKind(entry['signalKind']),
      unreadAttention: entry['unreadAttention'] === true,
      attachedClients:
        typeof entry['attachedClients'] === 'number' && Number.isFinite(entry['attachedClients'])
          ? Math.max(0, Math.floor(entry['attachedClients']))
          : 0,
    }
    byId.set(id, parsed)
    items.push(parsed)
  }

  if (Array.isArray(raw['terminals'])) {
    for (const item of raw['terminals']) addEntry('', item)
  } else if (Array.isArray(raw['items'])) {
    for (const item of raw['items']) addEntry('', item)
  } else if (isRecord(raw['byId'])) {
    for (const [key, val] of Object.entries(raw['byId'])) addEntry(key, val)
  } else if (isRecord(raw['terminals'])) {
    for (const [key, val] of Object.entries(raw['terminals'])) addEntry(key, val)
  }

  const rawTone = raw['attentionTone']
  const attentionTone =
    rawTone === 'error' || rawTone === 'warn' || rawTone === 'accent' || rawTone === 'ok' || rawTone === 'neutral'
      ? rawTone
      : 'neutral'

  return {
    doc: {
      attentionCount:
        typeof raw['attentionCount'] === 'number' && Number.isFinite(raw['attentionCount'])
          ? Math.max(0, Math.floor(raw['attentionCount']))
          : 0,
      attentionTone,
      hasWorking: raw['hasWorking'] === true,
      items,
    },
    byId,
  }
}

export function parsePresetsDoc(raw: unknown): TerminalPreset[] {
  const customItems: TerminalPreset[] = []
  const hidden = new Set<string>()

  if (isRecord(raw)) {
    if (Array.isArray(raw['hiddenBuiltinIds'])) {
      for (const id of raw['hiddenBuiltinIds']) {
        if (typeof id === 'string') hidden.add(id)
      }
    }
    const list = Array.isArray(raw['items']) ? raw['items'] : Array.isArray(raw['presets']) ? raw['presets'] : []
    for (const item of list) {
      if (!isRecord(item)) continue
      const id = typeof item['id'] === 'string' ? item['id'].trim() : ''
      const name = typeof item['name'] === 'string' ? item['name'].trim() : ''
      if (id === '' || name === '') continue
      // `command` / `args` / `env` are launch configuration stored in the plugin's PRIVATE doc and
      // are intentionally never part of the public `presets` projection (they may carry secrets).
      const blockedPatterns = Array.isArray(item['blockedPatterns'])
        ? item['blockedPatterns'].filter((p): p is string => typeof p === 'string')
        : undefined
      const workingPatterns = Array.isArray(item['workingPatterns'])
        ? item['workingPatterns'].filter((p): p is string => typeof p === 'string')
        : undefined
      const models = Array.isArray(item['models'])
        ? item['models']
            .map((m): TerminalPresetModelOption | null => {
              if (!isRecord(m)) return null
              const mId = typeof m['id'] === 'string' ? m['id'].trim() : ''
              if (mId === '') return null
              const mLabel = typeof m['label'] === 'string' && m['label'].trim() !== '' ? m['label'].trim() : mId
              const mSource = m['source'] === 'cli' || m['source'] === 'static' ? m['source'] : undefined
              return { id: mId, label: mLabel, ...(mSource ? { source: mSource } : {}) }
            })
            .filter((m): m is TerminalPresetModelOption => m !== null)
        : undefined
      const strategy =
        item['statusStrategy'] === 'shell' ||
        item['statusStrategy'] === 'agent-hook' ||
        item['statusStrategy'] === 'agent-heuristic'
          ? item['statusStrategy']
          : undefined
      customItems.push({
        id,
        name,
        ...(typeof item['icon'] === 'string' && item['icon'].trim() !== '' ? { icon: item['icon'] } : {}),
        ...(typeof item['probeBinary'] === 'string' && item['probeBinary'].trim() !== ''
          ? { probeBinary: item['probeBinary'] }
          : {}),
        ...(strategy !== undefined ? { statusStrategy: strategy } : {}),
        ...(blockedPatterns !== undefined && blockedPatterns.length > 0 ? { blockedPatterns } : {}),
        ...(workingPatterns !== undefined && workingPatterns.length > 0 ? { workingPatterns } : {}),
        ...(typeof item['modelFlag'] === 'string' && item['modelFlag'].trim() !== ''
          ? { modelFlag: item['modelFlag'].trim() }
          : {}),
        ...(typeof item['defaultModel'] === 'string' && item['defaultModel'].trim() !== ''
          ? { defaultModel: item['defaultModel'].trim() }
          : {}),
        ...(models !== undefined && models.length > 0 ? { models } : {}),
        builtin: item['builtin'] === true,
      })
    }
  }

  const byId = new Map<string, TerminalPreset>()
  for (const builtin of BUILTIN_DEFAULT_PRESETS) {
    if (!hidden.has(builtin.id)) byId.set(builtin.id, builtin)
  }
  for (const item of customItems) {
    const existing = byId.get(item.id)
    byId.set(item.id, existing ? { ...existing, ...item } : item)
  }
  return Array.from(byId.values())
}

// ---------------------------------------------------------------------------
// Line-oriented text <-> structured helpers (shared by Create & Preset drawers)
// ---------------------------------------------------------------------------

/** A rejected line in a multi-line editor (`KEY=VALUE` env or `model-id | label` models). */
export interface TerminalLineTextError {
  /** 1-based line number of the offending entry. */
  line: number
  /** Trimmed offending line for display. */
  raw: string
}

export type TerminalEnvTextParseResult =
  | { ok: true; env: Record<string, string> }
  | { ok: false; error: TerminalLineTextError }

/**
 * Parses user-entered `KEY=VALUE` lines (one per line) into an env map.
 * Blank lines are skipped; the value is everything after the FIRST `=` (may contain `=` or be
 * empty); duplicate keys keep the last occurrence. A line without `=` or with an empty key is
 * rejected instead of silently dropped so the user never loses a variable they meant to set.
 * Variable-name validity and reserved keys stay a server-side concern (`validateEnvMap`).
 */
export function parseEnvText(text: string): TerminalEnvTextParseResult {
  const env: Record<string, string> = {}
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!.trim()
    if (raw === '') continue
    const eq = raw.indexOf('=')
    const key = eq === -1 ? raw : raw.slice(0, eq).trim()
    if (eq === -1 || key === '') {
      return { ok: false, error: { line: i + 1, raw } }
    }
    env[key] = raw.slice(eq + 1).trim()
  }
  return { ok: true, env }
}

/** Inverse of `parseEnvText`: key-sorted `KEY=VALUE` lines for back-filling editor text. */
export function formatEnvText(env: Record<string, string> | undefined): string {
  if (!env) return ''
  return Object.keys(env)
    .sort()
    .map((key) => `${key}=${env[key] ?? ''}`)
    .join('\n')
}

export type TerminalPresetModelsTextParseResult =
  | { ok: true; models: Array<{ id: string; label: string }> }
  | { ok: false; error: TerminalLineTextError }

/**
 * Parses preset model list lines (`model-id` or `model-id | Display name`) into static model
 * options. Splitting happens at the FIRST `|` so labels may contain `|`; a label that is blank
 * after trimming falls back to the id. Blank lines are skipped; order and duplicate ids are
 * passed through for the server, which keeps the first occurrence. A line whose id is empty is
 * rejected instead of silently dropped so the user never loses an entry they meant to keep.
 * `MODEL_ID_PATTERN`, the entry cap, and label validation stay server-side concerns
 * (`validatePresetSaveInput`).
 */
export function parsePresetModelsText(text: string): TerminalPresetModelsTextParseResult {
  const models: Array<{ id: string; label: string }> = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!.trim()
    if (raw === '') continue
    const bar = raw.indexOf('|')
    const id = (bar === -1 ? raw : raw.slice(0, bar)).trim()
    if (id === '') {
      return { ok: false, error: { line: i + 1, raw } }
    }
    const label = bar === -1 ? id : raw.slice(bar + 1).trim()
    models.push({ id, label: label === '' ? id : label })
  }
  return { ok: true, models }
}

/** Inverse of `parsePresetModelsText`: server order kept; bare `id` when the label equals the id. */
export function formatPresetModelsText(
  models: readonly TerminalPresetModelOption[] | undefined,
): string {
  if (!models) return ''
  return models
    .map((m) => (m.label !== '' && m.label !== m.id ? `${m.id} | ${m.label}` : m.id))
    .join('\n')
}

export function parseProbeNodeResult(nodeId: string, raw: unknown): TerminalProbeNodeResult {
  if (!isRecord(raw)) {
    return { nodeId, supported: false, tmuxAvailable: false, presets: [] }
  }
  const capsRaw = isRecord(raw['capabilities']) ? raw['capabilities'] : raw
  const supported = raw['supported'] === true || capsRaw['supported'] === true || capsRaw['tmuxAvailable'] === true
  const tmuxAvailable = raw['tmuxAvailable'] === true || capsRaw['tmuxAvailable'] === true
  const presets: TerminalProbePresetStatus[] = []
  if (Array.isArray(raw['presets'])) {
    for (const p of raw['presets']) {
      if (!isRecord(p) || typeof p['id'] !== 'string') continue
      presets.push({
        id: p['id'],
        ...(typeof p['name'] === 'string' ? { name: p['name'] } : {}),
        available: p['available'] === true || p['installed'] === true,
        ...(typeof p['probeBinary'] === 'string' ? { probeBinary: p['probeBinary'] } : {}),
      })
    }
  } else if (isRecord(raw['installedPresets'])) {
    for (const [id, available] of Object.entries(raw['installedPresets'])) {
      presets.push({ id, available: available === true })
    }
  } else if (isRecord(capsRaw['availablePresets'])) {
    for (const [id, available] of Object.entries(capsRaw['availablePresets'])) {
      presets.push({ id, available: available === true })
    }
  }

  return {
    nodeId: typeof raw['nodeId'] === 'string' && raw['nodeId'] !== '' ? raw['nodeId'] : nodeId,
    ...(typeof raw['online'] === 'boolean' ? { online: raw['online'] } : {}),
    ...(typeof raw['platform'] === 'string'
      ? { platform: raw['platform'] }
      : typeof capsRaw['platform'] === 'string'
        ? { platform: capsRaw['platform'] }
        : {}),
    supported,
    tmuxAvailable,
    ...(typeof raw['tmuxVersion'] === 'string'
      ? { tmuxVersion: raw['tmuxVersion'] }
      : typeof capsRaw['tmuxVersion'] === 'string'
        ? { tmuxVersion: capsRaw['tmuxVersion'] }
        : {}),
    ...(typeof raw['reason'] === 'string'
      ? { reason: raw['reason'] }
      : typeof capsRaw['reason'] === 'string'
        ? { reason: capsRaw['reason'] }
        : typeof capsRaw['errorMessage'] === 'string'
          ? { reason: capsRaw['errorMessage'] }
          : {}),
    ...(typeof raw['installHint'] === 'string'
      ? { installHint: raw['installHint'] }
      : typeof capsRaw['installHint'] === 'string'
        ? { installHint: capsRaw['installHint'] }
        : {}),
    capabilities: {
      supported,
      tmuxAvailable,
      ...(typeof capsRaw['platform'] === 'string' ? { platform: capsRaw['platform'] } : {}),
      ...(typeof capsRaw['tmuxVersion'] === 'string' ? { tmuxVersion: capsRaw['tmuxVersion'] } : {}),
      ...(typeof capsRaw['reason'] === 'string'
        ? { reason: capsRaw['reason'] }
        : typeof capsRaw['errorMessage'] === 'string'
          ? { reason: capsRaw['errorMessage'] }
          : {}),
      ...(typeof capsRaw['installHint'] === 'string' ? { installHint: capsRaw['installHint'] } : {}),
      ...(typeof capsRaw['supportsExtendedKeys'] === 'boolean'
        ? { supportsExtendedKeys: capsRaw['supportsExtendedKeys'] }
        : {}),
      ...(typeof capsRaw['supportsAllowPassthrough'] === 'boolean'
        ? { supportsAllowPassthrough: capsRaw['supportsAllowPassthrough'] }
        : {}),
      ...(typeof capsRaw['supportsSubscription'] === 'boolean'
        ? { supportsSubscription: capsRaw['supportsSubscription'] }
        : {}),
      ...(typeof capsRaw['supportsPauseAfter'] === 'boolean'
        ? { supportsPauseAfter: capsRaw['supportsPauseAfter'] }
        : {}),
      ...(typeof capsRaw['supportsSendKeysHexUtf8'] === 'boolean'
        ? { supportsSendKeysHexUtf8: capsRaw['supportsSendKeysHexUtf8'] }
        : {}),
    },
    presets,
  }
}

export function parsePresetModelsResult(
  presetId: string,
  raw: unknown,
): TerminalPresetModelsResult {
  if (!isRecord(raw)) {
    return { presetId, supported: false, probed: false, items: [] }
  }
  const items: Array<{ id: string; label: string; source: 'static' | 'cli' }> = []
  const seen = new Set<string>()
  if (Array.isArray(raw['items'])) {
    for (const entry of raw['items']) {
      if (!isRecord(entry)) continue
      const id = typeof entry['id'] === 'string' ? entry['id'].trim() : ''
      if (id === '' || seen.has(id)) continue
      seen.add(id)
      const label =
        typeof entry['label'] === 'string' && entry['label'].trim() !== '' ? entry['label'].trim() : id
      const source: 'static' | 'cli' = entry['source'] === 'cli' ? 'cli' : 'static'
      items.push({ id, label, source })
    }
  }
  return {
    presetId: typeof raw['presetId'] === 'string' && raw['presetId'].trim() !== '' ? raw['presetId'].trim() : presetId,
    supported: raw['supported'] === true || items.length > 0,
    ...(typeof raw['modelFlag'] === 'string' && raw['modelFlag'].trim() !== ''
      ? { modelFlag: raw['modelFlag'].trim() }
      : {}),
    ...(typeof raw['defaultModel'] === 'string' && raw['defaultModel'].trim() !== ''
      ? { defaultModel: raw['defaultModel'].trim() }
      : {}),
    probed: raw['probed'] === true,
    ...(typeof raw['probeReason'] === 'string' && raw['probeReason'].trim() !== ''
      ? { probeReason: raw['probeReason'].trim() }
      : {}),
    items,
  }
}

export function synthesizeTerminalList(
  sessions: readonly TerminalSessionRecord[],
  summaryById: ReadonlyMap<string, TerminalSummaryEntry>,
  runtimeById: ReadonlyMap<string, TerminalRuntimeDetail>,
  nodes: HostNodesSlice | undefined,
): TerminalListItem[] {
  const nodeMap = new Map<string, NodeInfo>()
  if (nodes !== undefined) {
    for (const node of nodes) nodeMap.set(node.id, node)
  }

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
      const signalKind: TerminalAgentSignalKind =
        summary?.signalKind ?? runtime?.agentSignal?.kind ?? 'unknown'
      const agentSignal: TerminalAgentSignal =
        runtime?.agentSignal !== undefined && runtime.agentSignal.kind === signalKind
          ? runtime.agentSignal
          : defaultAgentSignal(signalKind)
      const unreadAttention = summary?.unreadAttention ?? runtime?.unreadAttention ?? false
      const attachedClients = summary?.attachedClients ?? runtime?.attachedClients ?? 0

      return {
        ...session,
        processState,
        agentSignal,
        unreadAttention,
        attachedClients,
        ...(runtime?.foregroundCommand !== undefined ? { foregroundCommand: runtime.foregroundCommand } : {}),
        ...(runtime?.paneTitle !== undefined ? { paneTitle: runtime.paneTitle } : {}),
        ...(runtime?.cols !== undefined ? { cols: runtime.cols } : {}),
        ...(runtime?.rows !== undefined ? { rows: runtime.rows } : {}),
        ...(runtime?.exitCode !== undefined ? { exitCode: runtime.exitCode } : {}),
        ...(runtime?.lastActivityAt !== undefined ? { lastActivityAt: runtime.lastActivityAt } : {}),
        ...(runtime?.error !== undefined
          ? { error: runtime.error }
          : runtime?.errorMessage !== undefined
            ? { error: runtime.errorMessage }
            : {}),
        nodeOnline,
      }
    })
}

// ---------------------------------------------------------------------------
// Conversation-Aligned Status Presentation (single source of truth)
// ---------------------------------------------------------------------------

export interface TerminalStatusPresentation {
  tone: StatusLightTone | null
  badgeTone?: BadgeTone
  badgeLabel?: string
  tooltip: string
}

export type TerminalStatusInput = Pick<
  TerminalListItem,
  'processState' | 'agentSignal' | 'unreadAttention' | 'exitCode' | 'error' | 'foregroundCommand'
>

/**
 * Aligns terminal status lights and badges 100% with Helmx `ConversationStatusLight`:
 * - Idle / unknown / read-exited terminals stay completely calm (`tone: null`, `badgeLabel: undefined`)
 *   with ZERO green "running" pill and ZERO status dot;
 * - Active states (`working`, `needs_attention`, unread `done`, `starting`, `offline`, `error`,
 *   unread `exited`) light up with crisp semantics and full diagnostic tooltip text.
 */
export function resolveTerminalStatusPresentation(
  item: TerminalStatusInput,
  locale: HelmxLocale,
): TerminalStatusPresentation {
  const tr = (text: LocalizedText): string => resolveLocalizedText(text, locale)

  if (item.processState === 'starting') {
    const label = tr({ en: 'Starting', 'zh-CN': '启动中' })
    return {
      tone: 'working',
      badgeTone: 'accent',
      badgeLabel: label,
      tooltip: label,
    }
  }

  if (item.processState === 'offline') {
    const label = tr({ en: 'Offline', 'zh-CN': '离线' })
    const tip = tr({ en: 'Node offline', 'zh-CN': '节点离线' })
    return {
      tone: 'idle',
      badgeTone: 'warn',
      badgeLabel: label,
      tooltip: tip,
    }
  }

  if (item.processState === 'error') {
    const label = tr({ en: 'Error', 'zh-CN': '错误' })
    return {
      tone: 'failed',
      badgeTone: 'err',
      badgeLabel: label,
      tooltip: item.error ? `${label}: ${item.error}` : label,
    }
  }

  if (item.processState === 'exited') {
    const label = tr({ en: 'Exited', 'zh-CN': '已退出' })
    const hasExitCode = item.exitCode !== undefined && item.exitCode !== null
    const isErrorExit = hasExitCode && item.exitCode !== 0
    const exitSuffix = hasExitCode ? ` (exit ${item.exitCode})` : ''
    const summaryPart = item.agentSignal.summary ? ` · ${item.agentSignal.summary}` : ''
    const tooltip = `${label}${exitSuffix}${summaryPart}`
    if (item.unreadAttention) {
      return {
        tone: isErrorExit ? 'failed' : 'done',
        badgeTone: isErrorExit ? 'err' : 'ok',
        badgeLabel: label,
        tooltip,
      }
    }
    return {
      tone: null,
      tooltip,
    }
  }

  // processState === 'running'
  const signal = item.agentSignal
  const sourceDetail =
    signal.source !== 'none'
      ? `${agentSignalSourceLabel(signal.source, locale)} (${signal.confidence})`
      : ''

  if (signal.kind === 'needs_attention') {
    const label = tr({ en: 'Needs Attention', 'zh-CN': '待确认' })
    const details = [label, sourceDetail, signal.summary].filter((p) => Boolean(p && p.trim() !== ''))
    return {
      tone: 'blocked',
      badgeTone: 'warn',
      badgeLabel: label,
      tooltip: details.join(' · '),
    }
  }

  if (signal.kind === 'working') {
    const label = tr({ en: 'Working', 'zh-CN': '工作中' })
    const details = [label, sourceDetail, signal.summary ?? item.foregroundCommand].filter(
      (p) => Boolean(p && p.trim() !== ''),
    )
    return {
      tone: 'working',
      badgeTone: 'accent',
      badgeLabel: label,
      tooltip: details.join(' · '),
    }
  }

  if (item.unreadAttention) {
    const label = tr({ en: 'Done', 'zh-CN': '已完成' })
    const details = [label, signal.summary].filter((p) => Boolean(p && p.trim() !== ''))
    return {
      tone: 'done',
      badgeTone: 'ok',
      badgeLabel: label,
      tooltip: details.join(' · '),
    }
  }

  // Calm idle state (idle_hint or unknown — idle shell, idle agy, vim, etc.)
  const idleLabel = tr({ en: 'Idle', 'zh-CN': '就绪' })
  return {
    tone: null,
    tooltip: item.foregroundCommand ? `${idleLabel} · ${item.foregroundCommand}` : idleLabel,
  }
}

/**
 * Plugin-bundle-safe equivalent of `isPluginSummaryActive` from `@helmx/protocol`:
 * returns true iff the target plugin is enabled, active (or status omitted), and error-free.
 */
export function isPluginActive(
  plugins: ReadonlyArray<Pick<PluginSummary, 'id' | 'enabled' | 'status' | 'error'>>,
  pluginId: string,
): boolean {
  const match = plugins.find((p) => p.id === pluginId)
  if (!match) return false
  return match.enabled && (match.status === undefined || match.status === 'active') && match.error === undefined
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
// URL target builders
// ---------------------------------------------------------------------------

export type TerminalOverviewStatusFilter = 'all' | 'attention' | 'running' | 'exited'

export type TerminalScreenDrawerId = 'presets' | 'shortcuts' | 'toolbar'

export function buildTerminalScreenTarget(params?: {
  id?: string
  node?: string
  cwd?: string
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
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, string[]> = {}
  for (const [nodeId, list] of Object.entries(raw as Record<string, unknown>)) {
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
  const cleanCwd = cwd.trim()
  if (cleanNode === '' || cleanCwd === '') return { ...prev }
  const existing = prev[cleanNode] ?? []
  const nextList = [cleanCwd, ...existing.filter((item) => item !== cleanCwd)].slice(
    0,
    MAX_RECENT_CWDS_PER_NODE,
  )
  return {
    ...prev,
    [cleanNode]: nextList,
  }
}

// ---------------------------------------------------------------------------
// Persisted state validators (for @helmx/ui usePersistedState)
// ---------------------------------------------------------------------------

export function parsePersistedFontSize(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined
  const rounded = Math.round(raw)
  if (rounded < TERMINAL_MIN_FONT_SIZE || rounded > TERMINAL_MAX_FONT_SIZE) return undefined
  return rounded
}

export function parsePersistedBoolean(raw: unknown): boolean | undefined {
  return typeof raw === 'boolean' ? raw : undefined
}

export function parsePersistedKeybarVisibility(raw: unknown): KeybarVisibilityOverride | undefined {
  if (raw === 'auto' || raw === 'show' || raw === 'hide') return raw
  return undefined
}

export function parsePersistedTerminalThemeMode(raw: unknown): TerminalThemeMode | undefined {
  if (raw === 'follow' || raw === 'light' || raw === 'dark') return raw
  return undefined
}

export function parsePersistedCollapsedNodes(raw: unknown): Record<string, boolean> | undefined {
  if (!isRecord(raw)) return undefined
  const out: Record<string, boolean> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'boolean') out[k] = v
  }
  return out
}

export const RECENT_TERMINAL_OPENED_AT_MAX_ENTRIES = 100

function clampRecentOpenedAtMap(
  entries: ReadonlyArray<readonly [string, number]>,
): Record<string, number> {
  const sorted = [...entries].sort((a, b) => b[1] - a[1])
  const bounded = sorted.slice(0, RECENT_TERMINAL_OPENED_AT_MAX_ENTRIES)
  const out: Record<string, number> = {}
  for (const [k, v] of bounded) {
    out[k] = v
  }
  return out
}

export function parsePersistedRecentOpenedAt(raw: unknown): Record<string, number> | undefined {
  if (!isRecord(raw)) return undefined
  const valid: Array<[string, number]> = []
  for (const [k, v] of Object.entries(raw)) {
    if (k !== '' && typeof v === 'number' && Number.isFinite(v) && v > 0) {
      valid.push([k, Math.floor(v)])
    }
  }
  return clampRecentOpenedAtMap(valid)
}

export function recordRecentOpenedAt(
  prev: Readonly<Record<string, number>>,
  id: string,
  now = Date.now(),
): Record<string, number> {
  if (!id || !Number.isFinite(now) || now <= 0) return { ...prev }
  const nextEntries: Array<[string, number]> = []
  for (const [k, v] of Object.entries(prev)) {
    if (k !== id && typeof v === 'number' && Number.isFinite(v) && v > 0) {
      nextEntries.push([k, v])
    }
  }
  nextEntries.push([id, Math.floor(now)])
  return clampRecentOpenedAtMap(nextEntries)
}

export function pruneRecentOpenedAt(
  prev: Readonly<Record<string, number>>,
  id: string,
): Record<string, number> {
  if (!(id in prev)) return prev as Record<string, number>
  const next = { ...prev }
  delete next[id]
  return next
}

export function resolveTerminalRecencyTimestamp(
  item: Pick<TerminalListItem, 'id' | 'lastActivityAt' | 'createdAt'>,
  recentOpenedAt: Readonly<Record<string, number>>,
): number {
  return Math.max(recentOpenedAt[item.id] ?? 0, item.lastActivityAt ?? 0, item.createdAt)
}

export function sortTerminalsByRecentActivity(
  items: readonly TerminalListItem[],
  recentOpenedAt: Readonly<Record<string, number>>,
): TerminalListItem[] {
  return [...items].sort((a, b) => {
    const recencyDiff =
      resolveTerminalRecencyTimestamp(b, recentOpenedAt) -
      resolveTerminalRecencyTimestamp(a, recentOpenedAt)
    if (recencyDiff !== 0) return recencyDiff
    const createdDiff = b.createdAt - a.createdAt
    if (createdDiff !== 0) return createdDiff
    return a.id.localeCompare(b.id)
  })
}

/**
 * Parses `list` action payload (`{ items: TerminalViewItem[] }`) into runtime detail records
 * for hydrating the Recent Terminals overview with `lastActivityAt`, `foregroundCommand`,
 * `paneTitle`, `agentSignal`, `exitCode`, `errorMessage`, and `nodeOnline`.
 */
export function parseTerminalListRuntimeDetails(raw: unknown): TerminalRuntimeDetail[] {
  if (!isRecord(raw) || !Array.isArray(raw['items'])) return []
  const out: TerminalRuntimeDetail[] = []
  for (const entry of raw['items']) {
    if (!isRecord(entry)) continue
    const id = typeof entry['id'] === 'string' ? entry['id'].trim() : ''
    if (id === '') continue
    const detail: TerminalRuntimeDetail = {
      id,
      processState: normalizeProcessState(entry['processState']),
      ...(entry['agentSignal'] !== undefined
        ? { agentSignal: parseAgentSignal(entry['agentSignal']) }
        : {}),
      ...(typeof entry['unreadAttention'] === 'boolean'
        ? { unreadAttention: entry['unreadAttention'] }
        : {}),
      ...(typeof entry['attachedClients'] === 'number' && Number.isFinite(entry['attachedClients'])
        ? { attachedClients: Math.max(0, Math.floor(entry['attachedClients'])) }
        : {}),
      ...(typeof entry['foregroundCommand'] === 'string' && entry['foregroundCommand'].trim() !== ''
        ? { foregroundCommand: entry['foregroundCommand'] }
        : {}),
      ...(typeof entry['paneTitle'] === 'string' && entry['paneTitle'].trim() !== ''
        ? { paneTitle: entry['paneTitle'] }
        : {}),
      ...(typeof entry['cols'] === 'number' && Number.isFinite(entry['cols'])
        ? { cols: entry['cols'] }
        : {}),
      ...(typeof entry['rows'] === 'number' && Number.isFinite(entry['rows'])
        ? { rows: entry['rows'] }
        : {}),
      ...(entry['exitCode'] === null ||
      (typeof entry['exitCode'] === 'number' && Number.isFinite(entry['exitCode']))
        ? { exitCode: entry['exitCode'] as number | null }
        : {}),
      ...(typeof entry['lastActivityAt'] === 'number' && Number.isFinite(entry['lastActivityAt'])
        ? { lastActivityAt: entry['lastActivityAt'] }
        : {}),
      ...(typeof entry['errorMessage'] === 'string' && entry['errorMessage'].trim() !== ''
        ? { errorMessage: entry['errorMessage'] }
        : {}),
      ...(typeof entry['error'] === 'string' && entry['error'].trim() !== ''
        ? { error: entry['error'] }
        : {}),
      ...(typeof entry['nodeOnline'] === 'boolean' ? { nodeOnline: entry['nodeOnline'] } : {}),
    }
    out.push(detail)
  }
  return out
}

export function formatRelativeActivityTime(
  ts: number | undefined,
  locale: HelmxLocale,
  now = Date.now(),
): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return ''
  const diffMs = Math.max(0, now - ts)
  const diffSec = Math.floor(diffMs / 1000)
  if (diffSec < 60) {
    return resolveLocalizedText({ en: 'Just now', 'zh-CN': '刚刚' }, locale)
  }
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) {
    return locale === 'zh-CN' ? `${diffMin} 分钟前` : `${diffMin}m ago`
  }
  const diffHours = Math.floor(diffMin / 60)
  if (diffHours < 24) {
    return locale === 'zh-CN' ? `${diffHours} 小时前` : `${diffHours}h ago`
  }
  const diffDays = Math.floor(diffHours / 24)
  if (diffDays < 7) {
    return locale === 'zh-CN' ? `${diffDays} 天前` : `${diffDays}d ago`
  }
  return formatTime(ts)
}

export function formatScrollToBottomWithCount(count: number, locale: HelmxLocale): string {
  const safeCount = Math.max(1, Math.floor(count))
  return locale === 'zh-CN'
    ? `回到底部 (${safeCount} 条新输出)`
    : `Scroll to bottom (${safeCount} new)`
}

export function formatAttachedClientsCount(count: number, locale: HelmxLocale): string {
  const safeCount = Math.max(0, Math.floor(count))
  if (locale === 'zh-CN') return `${safeCount} 连接`
  return safeCount === 1 ? '1 client' : `${safeCount} clients`
}

/** Full timestamp `YYYY-MM-DD HH:mm:ss` for terminal detail popover; invalid or non-positive returns `''`. */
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

/**
 * Formats the primary status text and warning highlight for the topbar title detail popover.
 * Applies `isWarn: true` strictly for `needs_attention`, `error`, and `offline`.
 */
export function resolveTerminalPopoverStatus(
  item: TerminalStatusInput,
  locale: HelmxLocale,
): TerminalPopoverStatusDetail {
  const tr = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  const summary = item.agentSignal.summary?.trim() ?? ''
  const summarySuffix = summary !== '' ? ` · ${summary}` : ''

  if (item.processState === 'offline') {
    return {
      text: tr({ en: 'Node offline', 'zh-CN': '节点离线' }),
      isWarn: true,
    }
  }
  if (item.processState === 'error') {
    const base = processStateLabel('error', locale)
    const err = item.error?.trim() ?? ''
    return {
      text: err !== '' ? `${base}: ${err}` : base,
      isWarn: true,
    }
  }
  if (item.processState === 'starting') {
    return {
      text: processStateLabel('starting', locale),
      isWarn: false,
    }
  }
  if (item.processState === 'exited') {
    const base = processStateLabel('exited', locale)
    const exitSuffix =
      item.exitCode !== undefined && item.exitCode !== null ? ` (exit ${item.exitCode})` : ''
    return {
      text: `${base}${exitSuffix}${summarySuffix}`,
      isWarn: false,
    }
  }
  if (item.agentSignal.kind === 'needs_attention') {
    return {
      text: `${tr({ en: 'Needs Attention', 'zh-CN': '待确认' })}${summarySuffix}`,
      isWarn: true,
    }
  }
  if (item.agentSignal.kind === 'working') {
    return {
      text: `${tr({ en: 'Working', 'zh-CN': '工作中' })}${summarySuffix}`,
      isWarn: false,
    }
  }
  return {
    text: `${processStateLabel('running', locale)}${summarySuffix}`,
    isWarn: false,
  }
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
  noTerminalsDesc: {
    en: 'Launch a persistent tmux terminal on any online Linux, macOS, or WSL2 node.',
    'zh-CN': '在任意在线 Linux、macOS 或 WSL2 节点上启动持久化 tmux 终端。',
  },
  selectTerminalTitle: { en: 'Select a terminal', 'zh-CN': '选择一个终端' },
  selectTerminalDesc: {
    en: 'Choose a terminal from the sidebar or create a new one.',
    'zh-CN': '从侧栏选择终端，或新建一个持久化终端会话。',
  },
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
  restart: { en: 'Restart', 'zh-CN': '重启' },
  rename: { en: 'Rename', 'zh-CN': '重命名' },
  closeTerminal: { en: 'Close Terminal', 'zh-CN': '关闭终端' },
  confirmCloseTitle: { en: 'Close terminal?', 'zh-CN': '关闭终端？' },
  confirmCloseDesc: {
    en: 'This terminates the remote tmux session and its running process.',
    'zh-CN': '此操作将终止节点上的 tmux 会话及其运行中的进程。',
  },
  cancel: { en: 'Cancel', 'zh-CN': '取消' },
  create: { en: 'Create', 'zh-CN': '创建' },
  save: { en: 'Save', 'zh-CN': '保存' },
  delete: { en: 'Delete', 'zh-CN': '删除' },
  reconnectNow: { en: 'Retry', 'zh-CN': '重试' },
  nodeRestartingBanner: {
    en: 'Node restarting, process kept alive',
    'zh-CN': '节点重启中，进程保持运行',
  },
  reconnectingBanner: {
    en: 'Reconnecting…',
    'zh-CN': '正在重连…',
  },
  reconnectStalledBanner: {
    en: 'Connection interrupted',
    'zh-CN': '连接中断',
  },
  connectingBanner: {
    en: 'Connecting…',
    'zh-CN': '正在连接…',
  },
  connectionErrorBanner: {
    en: 'Terminal disconnected',
    'zh-CN': '终端连接已断开',
  },
  exitedBanner: {
    en: 'Process exited',
    'zh-CN': '进程已退出',
  },
  offlineBanner: {
    en: 'Node offline, will auto-reattach',
    'zh-CN': '节点已离线，上线后自动恢复',
  },
  dismissStatusPill: {
    en: 'Dismiss status notice',
    'zh-CN': '收起状态提示',
  },
  selectOverlayTitle: { en: 'Text Selection Mode', 'zh-CN': '自由选区模式' },
  selectOverlayHint: {
    en: 'Select text natively, copy, or send directly to Helmx.',
    'zh-CN': '支持原生划选、复制或一键发送到 Helmx 对话。',
  },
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
  fieldPreset: { en: 'Preset', 'zh-CN': '启动预设' },
  fieldTitle: { en: 'Title (optional)', 'zh-CN': '标题（可选）' },
  fieldTitlePlaceholder: { en: 'Auto-generated from preset and folder', 'zh-CN': '留空则按预设与目录自动命名' },
  fieldEnv: { en: 'Startup Environment Variables (optional)', 'zh-CN': '启动环境变量（可选）' },
  fieldEnvPlaceholder: { en: 'KEY=VALUE, one per line', 'zh-CN': 'KEY=VALUE，每行一条' },
  fieldEnvHint: {
    en: 'Non-secret variables only. Never enter tokens, passwords, or keys: values are persisted in plain text with the preset or terminal record and appear in action results.',
    'zh-CN': '仅填写非机密变量，不要放 Token、密码、Key 等机密信息：这些值会随预设或终端记录明文持久化，并出现在动作返回值中。',
  },
  fieldEnvInvalid: { en: 'Invalid environment variable line, expected KEY=VALUE', 'zh-CN': '环境变量格式错误，每行需为 KEY=VALUE' },
  probingNode: { en: 'Probing tmux & CLI availability...', 'zh-CN': '正在探测节点 tmux 与 CLI 可用性...' },
  nodeUnsupported: {
    en: 'This node does not support persistent tmux terminals (POSIX with tmux >= 3.0 required).',
    'zh-CN': '该节点不支持持久 tmux 终端（需要装有 tmux >= 3.0 的 Linux / macOS / WSL2 节点）。',
  },
  presetInstalled: { en: 'Installed', 'zh-CN': '已安装' },
  presetNotFound: { en: 'Not found', 'zh-CN': '未安装' },
  presetId: { en: 'Preset ID', 'zh-CN': '预设 ID' },
  presetName: { en: 'Display Name', 'zh-CN': '显示名称' },
  presetCommand: { en: 'Command', 'zh-CN': '执行命令' },
  presetArgs: { en: 'Arguments (one per line)', 'zh-CN': '参数（每行一个，严格 argv）' },
  presetLaunchKeep: {
    en: 'Command / arguments are stored privately and not echoed back. Leave blank to keep the existing launch configuration; enter a value to replace it.',
    'zh-CN': '执行命令与参数私有存储、不会回显。留空将保留现有启动配置；填写则替换。',
  },
  presetProbeBinary: { en: 'Probe Binary (PATH)', 'zh-CN': '探测二进制名（PATH）' },
  presetStrategy: { en: 'Status Strategy', 'zh-CN': '状态观测策略' },
  presetBlockedPatterns: { en: 'Blocked Patterns (one per line)', 'zh-CN': '阻塞特征词（每行一个）' },
  presetWorkingPatterns: { en: 'Working Patterns (one per line)', 'zh-CN': '工作特征词（每行一个）' },
  presetWorkingPatternsHint: {
    en: 'Bottom-pane substrings (3..120 chars) that mark this preset as working (hot-applied to running terminals).',
    'zh-CN': '底部状态区命中即判定为工作中（3..120 字符纯子串，保存后对运行中终端立即生效）。',
  },
  newPreset: { en: 'New Preset', 'zh-CN': '新增预设' },
  editPreset: { en: 'Edit Preset', 'zh-CN': '编辑预设' },
  builtinTag: { en: 'Built-in', 'zh-CN': '内置' },
  customTag: { en: 'Custom', 'zh-CN': '自定义' },
  unreadBadge: { en: 'Unread', 'zh-CN': '未读' },
  workbenchEmpty: {
    en: 'No terminals in this workspace yet.',
    'zh-CN': '当前工作区暂无关联终端。',
  },
  quickLaunch: { en: 'Quick Launch', 'zh-CN': '快速启动' },
  openFullScreen: { en: 'Open Full Screen', 'zh-CN': '全屏打开' },
  nodeSlotTitle: { en: 'Persistent Terminals', 'zh-CN': '持久终端' },
  nodeSlotNew: { en: 'New Terminal Here', 'zh-CN': '在此节点新建终端' },
  nodeSlotEmpty: { en: 'No terminals on this node.', 'zh-CN': '该节点暂无持久终端。' },
  nodeSlotManage: { en: 'Open Workspace', 'zh-CN': '打开终端工作区' },
  settingsTitle: { en: 'Terminal Settings', 'zh-CN': '持久终端设置' },
  settingsNote: {
    en: 'Persistent terminals run inside Hub-isolated tmux sockets on POSIX nodes and survive browser close and node restarts.',
    'zh-CN': '持久终端运行在按 Hub 实例隔离的节点 tmux 会话中，关浏览器或节点重启升级均持续保活。',
  },
  kvActiveTerminals: { en: 'Open Terminals', 'zh-CN': '打开的终端' },
  kvAttentionCount: { en: 'Needs Attention', 'zh-CN': '待关注/确认' },
  kvWorkingCount: { en: 'Working', 'zh-CN': '运行中' },
  kvPresetsCount: { en: 'Presets', 'zh-CN': '可用预设' },
  reprobe: { en: 'Re-probe', 'zh-CN': '重新探测' },
  tmuxReady: { en: 'tmux ready', 'zh-CN': 'tmux 就绪' },
  tmuxUnavailable: { en: 'tmux unavailable', 'zh-CN': 'tmux 不可用' },
  platformUnsupported: { en: 'Platform unsupported', 'zh-CN': '平台不支持' },
  scrollBottom: { en: 'Bottom', 'zh-CN': '回底' },
  moreActions: { en: 'More actions', 'zh-CN': '更多操作' },
  renamePlaceholder: { en: 'Enter terminal title', 'zh-CN': '输入终端标题' },
  // Model picker
  fieldModel: { en: 'Model', 'zh-CN': '启动模型' },
  modelDefault: { en: 'CLI Default', 'zh-CN': '使用 CLI 默认模型' },
  modelCustom: { en: 'Custom model...', 'zh-CN': '自定义模型...' },
  modelCustomPlaceholder: { en: 'Enter model ID (e.g. gemini-3-pro)', 'zh-CN': '输入模型 ID（如 gemini-3-pro）' },
  modelSearchPlaceholder: { en: 'Filter models...', 'zh-CN': '筛选模型...' },
  refreshModels: { en: 'Refresh model list', 'zh-CN': '刷新模型列表' },
  loadingModels: { en: 'Probing available CLI models...', 'zh-CN': '正在探测节点可用模型...' },
  modelsStaticFallback: {
    en: 'Showing curated defaults',
    'zh-CN': '当前展示预设推荐列表',
  },
  modelsLiveSource: { en: 'CLI', 'zh-CN': '实时' },
  modelsStaticSource: { en: 'Preset', 'zh-CN': '预设' },
  presetModelFlag: { en: 'Model Flag', 'zh-CN': '模型参数名' },
  presetDefaultModel: { en: 'Default Model', 'zh-CN': '默认模型' },
  presetEnv: { en: 'Environment Variables (one per line)', 'zh-CN': '环境变量（每行一条）' },
  presetModels: { en: 'Model List (one per line)', 'zh-CN': '模型列表（每行一条）' },
  presetModelsPlaceholder: { en: 'model-id | Display name', 'zh-CN': 'model-id | 显示名' },
  presetModelsHint: {
    en: 'Fallback recommendations used when CLI probing fails or the node is offline. Only effective when Model Flag is set.',
    'zh-CN': 'CLI 探测失败或节点离线时使用的回退推荐列表；需填写「模型参数名」后才生效。',
  },
  presetModelsInvalid: {
    en: 'Invalid model list line, expected model-id or model-id | Display name',
    'zh-CN': '模型列表格式错误，每行需为 model-id 或 model-id | 显示名',
  },
  // Clipboard & URL Extractor
  extractLinks: { en: 'Links', 'zh-CN': '提取链接' },
  extractedLinksTitle: { en: 'Extracted Links', 'zh-CN': '终端链接' },
  filterLinksPlaceholder: { en: 'Filter URLs or hosts...', 'zh-CN': '筛选域名或链接...' },
  noLinksTitle: { en: 'No links found', 'zh-CN': '未检测到链接' },
  noLinksDesc: {
    en: 'HTTP, HTTPS, WS, and WSS URLs printed in this terminal appear here, including soft-wrapped multi-line links.',
    'zh-CN': '终端输出中的 HTTP/HTTPS/WS/WSS 链接会在此自动汇集，并支持跨行软折行拼接。',
  },
  noMatchingLinks: { en: 'No matching links', 'zh-CN': '没有匹配的链接' },
  copyAllLinks: { en: 'Copy All', 'zh-CN': '复制全部' },
  copiedAllLinks: { en: 'Copied All', 'zh-CN': '已复制全部' },
  openLink: { en: 'Open', 'zh-CN': '打开' },
  refreshLinks: { en: 'Rescan terminal output', 'zh-CN': '重新扫描终端输出' },
  portForward: { en: 'Port Forward', 'zh-CN': '一键端口转发' },
  portForwardCreated: { en: 'Port forward active on 127.0.0.1', 'zh-CN': '端口转发已就绪：127.0.0.1' },
  portForwardConflict: {
    en: 'Port forward could not be created directly; opened Port Forward manager.',
    'zh-CN': '端口转发创建冲突或受限，已打开端口转发管理页。',
  },
  copyOnSelect: { en: 'Copy on Select', 'zh-CN': '划词自动复制' },
  copyOnSelectHint: {
    en: 'Automatically copy selected text when dragging in the terminal.',
    'zh-CN': '在终端拖选文本松手后自动复制到剪贴板。',
  },
  pasteInsecureHint: {
    en: 'Clipboard read requires HTTPS or localhost; use native paste.',
    'zh-CN': '非安全上下文无法读取剪贴板，请使用系统粘贴。',
  },
  pasteDeniedHint: {
    en: 'Clipboard read permission denied; use native paste.',
    'zh-CN': '剪贴板读取权限被拒绝，请使用系统粘贴。',
  },
  pasteAgentCtrlVInsecureHint: {
    en: 'On HTTP LAN, use Cmd+V or drag and drop to paste images.',
    'zh-CN': '非 HTTPS 环境下请使用 Cmd+V 或拖放图片进行粘贴。',
  },
  imageUploading: {
    en: 'Uploading image...',
    'zh-CN': '正在上传图片...',
  },
  imageUploadTooLarge: {
    en: 'Image exceeds the 15 MiB limit.',
    'zh-CN': '图片大小超过 15 MiB 上限。',
  },
  imageUploadFailed: {
    en: 'Failed to paste image',
    'zh-CN': '图片粘贴上传失败',
  },
  imageDropHint: {
    en: 'Drop image to insert path',
    'zh-CN': '松开以上传并插入图片路径',
  },
  // Enhanced SearchBar
  caseSensitive: { en: 'Match Case', 'zh-CN': '区分大小写' },
  regexMode: { en: 'Regular Expression', 'zh-CN': '正则表达式' },
  noMatches: { en: 'No matches', 'zh-CN': '无匹配' },
  invalidRegex: { en: 'Invalid regex', 'zh-CN': '正则无效' },
  // Desktop Notifications
  desktopNotifications: { en: 'Desktop Notifications', 'zh-CN': '桌面通知' },
  desktopNotificationsHint: {
    en: 'Notify when an unfocused terminal requests attention, finishes, or emits OSC/Bell alerts.',
    'zh-CN': '当后台终端进入待确认、完成或触发 OSC/Bell 通知时发送桌面提醒。',
  },
  notificationsDenied: {
    en: 'Browser notification permission is blocked.',
    'zh-CN': '浏览器已阻止桌面通知权限。',
  },
  notificationsUnsupported: {
    en: 'Desktop notifications require a secure context (HTTPS or localhost).',
    'zh-CN': '桌面通知需要安全上下文（HTTPS 或 localhost）。',
  },
  notificationBellTitle: { en: 'Terminal Bell', 'zh-CN': '终端提醒' },
  notificationBellBody: { en: 'Bell alert received', 'zh-CN': '终端触发了响铃提醒' },
  notificationNeedsAttention: { en: 'Waiting for your input', 'zh-CN': '终端正在等待你的确认' },
  notificationDone: { en: 'Task completed', 'zh-CN': '终端任务已完成' },
  // Overview & Mobile Link Confirmation Pill
  allTerminals: { en: 'All Terminals', 'zh-CN': '全部终端' },
  recentTerminals: { en: 'Recent Terminals', 'zh-CN': '最近使用的终端' },
  allNodes: { en: 'All Nodes', 'zh-CN': '全部节点' },
  noMatchingTerminals: { en: 'No matching terminals', 'zh-CN': '没有匹配的终端' },
  noMatchingTerminalsHint: {
    en: 'Try adjusting the node filter or clearing the search query.',
    'zh-CN': '可尝试切换节点筛选或清空搜索关键词。',
  },
  resetFilters: { en: 'Reset Filters', 'zh-CN': '重置筛选' },
  portForwardShort: { en: 'Port Forward', 'zh-CN': '端口映射' },
  dismissLinkPrompt: { en: 'Dismiss link prompt', 'zh-CN': '关闭链接提示' },
  // Topbar title detail popover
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
  metaTmuxSession: { en: 'tmux session', 'zh-CN': 'tmux 会话' },
  metaClients: { en: 'Clients', 'zh-CN': '连接数' },
  metaConversation: { en: 'Conversation', 'zh-CN': '关联会话' },
  metaCreatedAt: { en: 'Created', 'zh-CN': '创建时间' },
  metaLastActivity: { en: 'Last activity', 'zh-CN': '最近活动' },
  // Navigation, clearing, pruning, filters & ergonomics
  allTerminalsOverview: { en: 'All Terminals', 'zh-CN': '终端总览' },
  clearTerminal: { en: 'Clear Screen', 'zh-CN': '清空屏幕' },
  clearTerminalDone: { en: 'Screen and scrollback cleared', 'zh-CN': '已清空屏幕与历史回滚' },
  clearTerminalAlternateHint: {
    en: 'Alternate screen is active; redrawn display without clearing scrollback.',
    'zh-CN': '当前处于全屏 TUI 模式，仅重绘画面未清空历史回滚。',
  },
  pruneExited: { en: 'Clean Exited', 'zh-CN': '清理已退出' },
  pruneExitedConfirmTitle: { en: 'Close all exited terminals?', 'zh-CN': '清理全部已退出终端？' },
  pruneExitedConfirmDesc: {
    en: 'This permanently destroys exited tmux sessions and their saved scrollback logs.',
    'zh-CN': '此操作将永久销毁全部已退出终端的 tmux 会话及回滚日志。',
  },
  statusFilterAll: { en: 'All', 'zh-CN': '全部' },
  statusFilterAttention: { en: 'Attention', 'zh-CN': '待确认' },
  statusFilterRunning: { en: 'Running', 'zh-CN': '运行中' },
  statusFilterExited: { en: 'Exited', 'zh-CN': '已退出' },
  recentDirectories: { en: 'Recent directories', 'zh-CN': '最近目录' },
  workbenchThisWorkspace: { en: 'Current Workspace', 'zh-CN': '当前工作区' },
  workbenchOtherOnNode: { en: 'Other Terminals on Node', 'zh-CN': '同节点其他终端' },
  workbenchQuickLaunch: { en: 'Launch', 'zh-CN': '快启' },
  copyCwd: { en: 'Copy directory', 'zh-CN': '复制目录' },
  copyTmuxSession: { en: 'Copy tmux session', 'zh-CN': '复制 tmux 会话名' },
  copyTerminalId: { en: 'Copy terminal ID', 'zh-CN': '复制终端 ID' },
  nodeOffline: { en: 'Offline', 'zh-CN': '离线' },
  collapsedAttentionBadge: { en: 'Needs attention', 'zh-CN': '有待确认终端' },
  manageShortcuts: { en: 'Manage Shortcuts', 'zh-CN': '管理快捷键' },
  manageMobileToolbar: { en: 'Customize Mobile Toolbar', 'zh-CN': '自定义移动工具栏' },
  keybarPolicyLabel: { en: 'Bottom Keybar', 'zh-CN': '底部快捷按键栏' },
  keybarPolicyHint: {
    en: 'Auto shows on mobile/touch screens and hides on fine-pointer desktops.',
    'zh-CN': '自动模式在移动端/触屏展示、桌面端隐藏；也可强制常显或隐藏。',
  },
  keybarPolicyAuto: { en: 'Auto', 'zh-CN': '自动' },
  keybarPolicyShow: { en: 'Always Show', 'zh-CN': '始终显示' },
  keybarPolicyHide: { en: 'Hide', 'zh-CN': '隐藏' },
  themeModeLabel: { en: 'Terminal Theme', 'zh-CN': '终端配色' },
  themeModeHint: {
    en: 'Follows the app light/dark theme by default, or pins the terminal canvas to light or dark.',
    'zh-CN': '默认跟随界面浅色/深色主题，也可单独固定为浅色或深色画布。',
  },
  themeModeFollow: { en: 'Follow', 'zh-CN': '跟随界面' },
  themeModeLight: { en: 'Light', 'zh-CN': '浅色' },
  themeModeDark: { en: 'Dark', 'zh-CN': '深色' },
} as const satisfies Record<string, LocalizedText>

export function processStateLabel(state: TerminalProcessState, locale: HelmxLocale): string {
  const map: Record<TerminalProcessState, LocalizedText> = {
    starting: { en: 'Starting', 'zh-CN': '启动中' },
    running: { en: 'Running', 'zh-CN': '运行中' },
    exited: { en: 'Exited', 'zh-CN': '已退出' },
    offline: { en: 'Offline', 'zh-CN': '离线' },
    error: { en: 'Error', 'zh-CN': '异常' },
  }
  return resolveLocalizedText(map[state], locale)
}

export function agentSignalLabel(kind: TerminalAgentSignalKind, locale: HelmxLocale): string {
  const map: Record<TerminalAgentSignalKind, LocalizedText> = {
    unknown: { en: 'Idle', 'zh-CN': '就绪' },
    working: { en: 'Working', 'zh-CN': '执行中' },
    needs_attention: { en: 'Needs Attention', 'zh-CN': '待确认' },
    idle_hint: { en: 'Idle Hint', 'zh-CN': '静默提示' },
  }
  return resolveLocalizedText(map[kind], locale)
}

export function agentSignalSourceLabel(source: TerminalAgentSignalSource, locale: HelmxLocale): string {
  const map: Record<TerminalAgentSignalSource, LocalizedText> = {
    none: { en: 'None', 'zh-CN': '无信号' },
    hook: { en: 'CLI Hook', 'zh-CN': 'CLI Hook' },
    osc_bell: { en: 'OSC / Bell', 'zh-CN': '终端通知' },
    tmux_meta: { en: 'tmux Meta', 'zh-CN': 'tmux 元数据' },
    output_heuristic: { en: 'Heuristic', 'zh-CN': '输出启发式' },
  }
  return resolveLocalizedText(map[source], locale)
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

/** Localized `head (line N): raw` diagnostic for a rejected multi-line editor line. */
export function formatLineTextError(
  error: TerminalLineTextError,
  locale: HelmxLocale,
  head: LocalizedText,
): string {
  const where = locale === 'zh-CN' ? `第 ${error.line} 行` : `line ${error.line}`
  return `${resolveLocalizedText(head, locale)} (${where}): ${error.raw}`
}

/** Localized diagnostic for a rejected `KEY=VALUE` line, e.g. `... (line 2): FOO BAR`. */
export function formatEnvTextError(error: TerminalLineTextError, locale: HelmxLocale): string {
  return formatLineTextError(error, locale, TERMINAL_COPY.fieldEnvInvalid)
}
