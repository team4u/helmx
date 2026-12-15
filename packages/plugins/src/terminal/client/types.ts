/**
 * Client-side DTOs, WS channel protocol types, 3-axis status helpers,
 * persisted-state parsers, and bilingual UI copy for `builtin:terminal` (pure TS).
 */
import { formatTime, resolveLocalizedText, type BadgeTone, type HelmxIconName, type HelmxLocale, type LocalizedText, type StatusLightTone } from '@helmx/ui'
import type { HostNodesSlice, NodeInfo, PluginSummary } from '@helmx/protocol/browser'
import type {
  CreateTerminalInput, TerminalAgentSignal, TerminalAgentSignalConfidence, TerminalAgentSignalKind, TerminalAgentSignalSource,
  TerminalClientControlMessage, TerminalDetailedRuntime, TerminalDesiredState, TerminalPresetModelOption, TerminalPresetModelsResult,
  TerminalPresetsDoc, TerminalProcessState, TerminalProbePresetAvailability, TerminalPublicPreset, TerminalRecentWorkspaceItem,
  TerminalServerControlMessage, TerminalSession, TerminalStatusStrategy, TerminalSummaryEntry as TerminalSummaryEntryContract, TerminalViewItem,
} from '../contracts.js'
import {
  asRecord, compactObj, parseRecordList, readBool, readEnum, readFiniteNum, readNonBlank, readNonNegInt,
  readOptBool, readOptEnum, readOptFiniteNum, readSafeInt, readStr, readTrimmed, readTrimmedFields,
} from './parse-helpers.ts'
import { extractClientFolderName, extractClientParentAndFolder, normalizeClientWorkspaceCwd, type ProbeCapabilitiesSummary } from './backend-guide.ts'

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

export const resolveDefaultTerminalFontSize = (isMobile: boolean): number =>
  isMobile ? TERMINAL_MOBILE_DEFAULT_FONT_SIZE : TERMINAL_DESKTOP_DEFAULT_FONT_SIZE

export type {
  CreateTerminalInput, TerminalAgentSignal, TerminalAgentSignalConfidence, TerminalAgentSignalKind, TerminalAgentSignalSource,
  TerminalDesiredState, TerminalPresetModelOption, TerminalPresetModelsResult, TerminalPresetsDoc, TerminalProcessState,
  TerminalRecentWorkspaceItem, TerminalSession, TerminalStatusStrategy,
}
export type TerminalPreset = TerminalPublicPreset
export type TerminalSummaryEntry = Pick<TerminalSummaryEntryContract, 'id' | 'title' | 'processState' | 'signalKind' | 'unreadAttention' | 'attachedClients'>
export type TerminalRuntimeDetail = Partial<TerminalDetailedRuntime> & Pick<TerminalDetailedRuntime, 'id' | 'processState'> & { nodeOnline?: boolean }
export type TerminalListItem = Omit<TerminalViewItem, 'cols' | 'rows'> & { cols?: number; rows?: number }
export type TerminalProbePresetStatus = Pick<TerminalProbePresetAvailability, 'id' | 'available'>

export interface TerminalProbeNodeResult {
  nodeId: string
  online: boolean
  capabilities: ProbeCapabilitiesSummary
  presets: TerminalProbePresetStatus[]
}
export interface TerminalCreateResult { item: TerminalViewItem; deduplicated: boolean }
export type TerminalResetFrame = Extract<TerminalServerControlMessage, { type: 'reset' }>
export type TerminalStatusFrame = Extract<TerminalServerControlMessage, { type: 'status' }>
export type TerminalServerControlFrame = TerminalServerControlMessage | { type: 'ok' } | { type: 'error'; code?: string; message?: string }
export type TerminalClientControlFrame = TerminalClientControlMessage | { type: 'auth'; ticket: string }
export type TerminalConnectionPhase = 'idle' | 'connecting' | 'authenticating' | 'connected' | 'reconnecting' | 'closed' | 'error'

const M = (id: string, label: string): TerminalPresetModelOption => ({ id, label })

/** Browser display projection of built-in presets (no private `command` / `args` / `env` in browser bundle). */
export const BUILTIN_DEFAULT_PRESETS: readonly TerminalPreset[] = [
  { id: 'shell', name: 'Shell', icon: 'terminal', statusStrategy: 'shell', builtin: true },
  {
    id: 'agy', name: 'Antigravity (agy)', icon: 'sparkles', probeBinary: 'agy', statusStrategy: 'agent-heuristic',
    blockedPatterns: ['Do you want to proceed?', '(y/n)', '[y/N]', '[Y/n]'], workingPatterns: ['esc to interrupt'], modelFlag: '--model',
    models: [
      M('gemini-4-neon-high', 'Gemini 4 Neon (High)'), M('gemini-4-neon-medium', 'Gemini 4 Neon (Medium)'),
      M('gemini-4-carbon-high', 'Gemini 4 Carbon (High)'), M('gemini-4-hydrogen-high', 'Gemini 4 Hydrogen (High)'),
      M('claude-opus-5-5-high', 'Claude Opus 5.5 (High)'), M('claude-sonnet-5-5-high', 'Claude Sonnet 5.5 (High)'),
    ],
    builtin: true,
  },
  {
    id: 'claude', name: 'Claude Code', icon: 'bot', probeBinary: 'claude', statusStrategy: 'agent-hook',
    blockedPatterns: ['Do you want to proceed?', 'Yes, allow', 'Allow once', '(y/n)'], workingPatterns: ['esc to interrupt'],
    modelFlag: '--model', defaultModel: 'claude-sonnet-4-6',
    models: [M('claude-sonnet-4-6', 'Claude Sonnet 4.6'), M('claude-opus-4-6', 'Claude Opus 4.6'), M('claude-haiku-4-5', 'Claude Haiku 4.5')],
    builtin: true,
  },
  {
    id: 'codex', name: 'Codex CLI', icon: 'code', probeBinary: 'codex', statusStrategy: 'agent-heuristic',
    blockedPatterns: ['Allow command?', '(y/n)', '[y/N]'], workingPatterns: ['esc to interrupt'],
    modelFlag: '--model', defaultModel: 'gpt-5.4',
    models: [M('gpt-5.4', 'GPT-5.4'), M('gpt-5.3-codex', 'GPT-5.3 Codex'), M('o3', 'o3')],
    builtin: true,
  },
]

export type KeybarVisibilityOverride = 'auto' | 'show' | 'hide'
export type TerminalThemeMode = 'follow' | 'light' | 'dark'
export const resolveEffectiveTerminalTheme = (mode: TerminalThemeMode, hostTheme: 'light' | 'dark'): 'light' | 'dark' =>
  mode === 'follow' ? hostTheme : mode
export const nextTerminalThemeMode = (prev: TerminalThemeMode): TerminalThemeMode =>
  prev === 'follow' ? 'light' : prev === 'light' ? 'dark' : 'follow'

// Defensive doc & payload parsers

const VALID_PROCESS_STATES = new Set<TerminalProcessState>(['starting', 'running', 'exited', 'offline', 'error'])
const VALID_SIGNAL_KINDS = new Set<TerminalAgentSignalKind>(['unknown', 'working', 'needs_attention', 'idle_hint'])
const VALID_SIGNAL_SOURCES = new Set<TerminalAgentSignalSource>(['none', 'hook', 'osc_bell', 'tmux_meta', 'output_heuristic'])
const VALID_SIGNAL_CONFIDENCES = new Set<TerminalAgentSignalConfidence>(['high', 'medium', 'low'])
const VALID_STRATEGIES = new Set<TerminalStatusStrategy>(['shell', 'agent-hook', 'agent-heuristic'])
const VALID_WORKSPACE_SOURCES = new Set<'terminal' | 'profile'>(['terminal', 'profile'])
const PROBE_TRIMMED_KEYS = ['arch', 'buildCommit', 'buildDate', 'defaultShell', 'managedBinDir', 'installHint', 'errorCode', 'errorMessage'] as const

export const defaultAgentSignal = (kind: TerminalAgentSignalKind = 'unknown'): TerminalAgentSignal => ({
  kind, source: 'none', confidence: 'low', updatedAt: 0,
})
export const normalizeProcessState = (value: unknown): TerminalProcessState =>
  typeof value === 'string' && VALID_PROCESS_STATES.has(value as TerminalProcessState) ? (value as TerminalProcessState) : 'offline'
export const normalizeSignalKind = (value: unknown): TerminalAgentSignalKind =>
  typeof value === 'string' && VALID_SIGNAL_KINDS.has(value as TerminalAgentSignalKind) ? (value as TerminalAgentSignalKind) : 'unknown'

export function parseAgentSignal(raw: unknown): TerminalAgentSignal {
  const rec = asRecord(raw)
  if (!rec) return defaultAgentSignal()
  return compactObj({
    kind: normalizeSignalKind(rec['kind']),
    source: readEnum(rec, 'source', VALID_SIGNAL_SOURCES, 'none'),
    confidence: readEnum(rec, 'confidence', VALID_SIGNAL_CONFIDENCES, 'low'),
    summary: readNonBlank(rec, 'summary'),
    updatedAt: readFiniteNum(rec, 'updatedAt', 0),
  })
}

export function parseSessionsDoc(raw: unknown): TerminalSession[] {
  return parseRecordList(raw, 'items', (item) => {
    const id = readTrimmed(item, 'id')
    const nodeId = readTrimmed(item, 'nodeId')
    if (!id || !nodeId) return undefined
    return compactObj({
      id, nodeId,
      cwd: readStr(item, 'cwd') ?? '',
      title: readNonBlank(item, 'title') ?? id,
      presetId: readNonBlank(item, 'presetId') ?? 'shell',
      tmuxSessionName: readStr(item, 'tmuxSessionName') ?? '',
      ownerId: readStr(item, 'ownerId') ?? '',
      generation: readFiniteNum(item, 'generation', 1),
      requestId: readStr(item, 'requestId'),
      conversationId: readSafeInt(item, 'conversationId'),
      createdAt: readFiniteNum(item, 'createdAt', 0),
      desiredState: item['desiredState'] === 'closing' ? ('closing' as const) : ('open' as const),
      model: readTrimmed(item, 'model'),
    })
  })
}

export interface TerminalSummarySnapshot { attentionCount: number; byId: ReadonlyMap<string, TerminalSummaryEntry> }

export function parseSummaryDoc(raw: unknown): TerminalSummarySnapshot {
  const rec = asRecord(raw)
  const byId = new Map<string, TerminalSummaryEntry>()
  if (!rec || !Array.isArray(rec['terminals'])) return { attentionCount: 0, byId }
  for (const entryRaw of rec['terminals']) {
    const entry = asRecord(entryRaw)
    const id = entry ? readStr(entry, 'id') : undefined
    if (!entry || !id) continue
    byId.set(id, compactObj({
      id, title: readStr(entry, 'title') || undefined,
      processState: normalizeProcessState(entry['processState']),
      signalKind: normalizeSignalKind(entry['signalKind']),
      unreadAttention: entry['unreadAttention'] === true,
      attachedClients: readNonNegInt(entry, 'attachedClients', 0),
    }))
  }
  return { attentionCount: readNonNegInt(rec, 'attentionCount', 0), byId }
}

const optionalStringList = (rec: Record<string, unknown>, key: string): string[] | undefined => {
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

export function parsePresetsDoc(raw: unknown): TerminalPreset[] {
  const rec = asRecord(raw)
  const hidden = new Set<string>(Array.isArray(rec?.['hiddenBuiltinIds']) ? rec['hiddenBuiltinIds'].filter((id): id is string => typeof id === 'string') : [])
  const byId = new Map<string, TerminalPreset>()
  for (const b of BUILTIN_DEFAULT_PRESETS) if (!hidden.has(b.id)) byId.set(b.id, b)
  for (const ov of parseRecordList(raw, 'items', (item) => {
    const id = readTrimmed(item, 'id')
    const name = readTrimmed(item, 'name')
    if (!id || !name) return undefined
    return compactObj({
      id, name, ...readTrimmedFields(item, ['icon', 'probeBinary', 'modelFlag', 'defaultModel']),
      statusStrategy: readOptEnum(item, 'statusStrategy', VALID_STRATEGIES),
      blockedPatterns: optionalStringList(item, 'blockedPatterns'),
      workingPatterns: optionalStringList(item, 'workingPatterns'),
      models: parsePresetModelOptions(item['models']),
      builtin: item['builtin'] === true,
    })
  })) byId.set(ov.id, { ...byId.get(ov.id), ...ov })
  return Array.from(byId.values())
}

// Line-oriented text <-> structured helpers

export interface TerminalLineTextError { line: number; raw: string }
export type TerminalEnvTextParseResult = { ok: true; env: Record<string, string> } | { ok: false; error: TerminalLineTextError }
export type TerminalPresetModelsTextParseResult = { ok: true; models: Array<{ id: string; label: string }> } | { ok: false; error: TerminalLineTextError }

export function parseEnvText(text: string): TerminalEnvTextParseResult {
  const env: Record<string, string> = {}
  for (const [i, line] of text.split('\n').entries()) {
    const raw = line.trim()
    if (raw === '') continue
    const eq = raw.indexOf('=')
    const key = eq === -1 ? raw : raw.slice(0, eq).trim()
    if (eq === -1 || key === '') return { ok: false, error: { line: i + 1, raw } }
    env[key] = raw.slice(eq + 1).trim()
  }
  return { ok: true, env }
}

export function parsePresetModelsText(text: string): TerminalPresetModelsTextParseResult {
  const models: Array<{ id: string; label: string }> = []
  for (const [i, line] of text.split('\n').entries()) {
    const raw = line.trim()
    if (raw === '') continue
    const bar = raw.indexOf('|')
    const id = (bar === -1 ? raw : raw.slice(0, bar)).trim()
    if (id === '') return { ok: false, error: { line: i + 1, raw } }
    const label = bar === -1 ? id : raw.slice(bar + 1).trim()
    models.push({ id, label: label || id })
  }
  return { ok: true, models }
}

export const formatPresetModelsText = (models: readonly TerminalPresetModelOption[] | undefined): string =>
  models ? models.map((m) => (m.label !== '' && m.label !== m.id ? `${m.id} | ${m.label}` : m.id)).join('\n') : ''

/** Fail-closed parser for `probe_node`: unknown backend/status or unsupported platform always reports blocked/error. */
export function parseProbeNodeResult(nodeId: string, raw: unknown): TerminalProbeNodeResult {
  const rec = asRecord(raw)
  const caps = asRecord(rec?.['capabilities'])
  if (!rec || !caps) {
    return { nodeId, online: false, capabilities: { platform: '', supported: false, backend: 'tmux', status: 'error', available: false }, presets: [] }
  }
  const presets = parseRecordList(rec, 'presets', (p) => {
    const id = readStr(p, 'id')
    return id !== undefined ? { id, available: p['available'] === true } : undefined
  })
  const rawBackend = caps['backend']
  const knownBackend = rawBackend === 'tmux' || rawBackend === 'psmux'
  const rawStatus = caps['status']
  const knownStatus = rawStatus === 'ready' || rawStatus === 'missing' || rawStatus === 'incompatible' || rawStatus === 'error'
  const supported = knownBackend && caps['supported'] === true
  const status: ProbeCapabilitiesSummary['status'] = supported && knownStatus ? rawStatus : 'error'
  return {
    nodeId: readStr(rec, 'nodeId') || nodeId,
    online: rec['online'] === true,
    capabilities: compactObj({
      platform: readStr(caps, 'platform') ?? '', supported,
      backend: rawBackend === 'psmux' ? ('psmux' as const) : ('tmux' as const),
      status, available: supported && status === 'ready' && caps['available'] === true,
      version: readStr(caps, 'version'), ...readTrimmedFields(caps, PROBE_TRIMMED_KEYS),
    }),
    presets,
  }
}

export function parsePresetModelsResult(presetId: string, raw: unknown): TerminalPresetModelsResult {
  const rec = asRecord(raw)
  if (!rec) return { presetId, supported: false, probed: false, items: [] }
  const seen = new Set<string>()
  const items = parseRecordList(rec, 'items', (entry) => {
    const id = readTrimmed(entry, 'id')
    if (!id || seen.has(id)) return undefined
    seen.add(id)
    return { id, label: readTrimmed(entry, 'label') ?? id, source: entry['source'] === 'cli' ? ('cli' as const) : ('static' as const) }
  })
  return compactObj({
    presetId: readTrimmed(rec, 'presetId') ?? presetId,
    supported: rec['supported'] === true || items.length > 0,
    ...readTrimmedFields(rec, ['modelFlag', 'defaultModel', 'probeReason']),
    probed: readBool(rec, 'probed', false),
    items,
  })
}

export function synthesizeTerminalList(
  sessions: readonly TerminalSession[],
  summaryById: ReadonlyMap<string, TerminalSummaryEntry>,
  runtimeById: ReadonlyMap<string, TerminalRuntimeDetail>,
  nodes: HostNodesSlice | undefined,
): TerminalListItem[] {
  const nodeMap = new Map<string, NodeInfo>((nodes ?? []).map((n) => [n.id, n]))
  return sessions.filter((s) => s.desiredState !== 'closing').map((session) => {
    const s = summaryById.get(session.id)
    const r = runtimeById.get(session.id)
    const node = nodeMap.get(session.nodeId)
    const nodeOnline = r?.nodeOnline ?? (node !== undefined ? node.online : session.nodeId === 'local')
    const processState: TerminalProcessState = !nodeOnline ? 'offline' : (s?.processState ?? r?.processState ?? 'running')
    const signalKind = s?.signalKind ?? r?.agentSignal?.kind ?? 'unknown'
    const agentSignal = r?.agentSignal !== undefined && r.agentSignal.kind === signalKind ? r.agentSignal : defaultAgentSignal(signalKind)
    return compactObj({
      ...session, processState, agentSignal, nodeOnline,
      unreadAttention: s?.unreadAttention ?? r?.unreadAttention ?? false,
      attachedClients: s?.attachedClients ?? r?.attachedClients ?? 0,
      foregroundCommand: r?.foregroundCommand, activeProcess: r?.activeProcess, paneTitle: r?.paneTitle,
      cols: r?.cols, rows: r?.rows, exitCode: r?.exitCode, lastActivityAt: r?.lastActivityAt, errorMessage: r?.errorMessage,
    })
  })
}

// Status presentation & navigation builders

export interface TerminalStatusPresentation { tone: StatusLightTone | null; badgeTone?: BadgeTone; badgeLabel?: string; tooltip: string }
export type TerminalStatusInput = Pick<TerminalListItem, 'processState' | 'agentSignal' | 'unreadAttention' | 'exitCode' | 'errorMessage' | 'foregroundCommand'>

const joinDetails = (parts: ReadonlyArray<string | undefined>): string => parts.filter((p): p is string => Boolean(p?.trim())).join(' · ')

export function resolveTerminalStatusPresentation(item: TerminalStatusInput, locale: HelmxLocale): TerminalStatusPresentation {
  const tr = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  if (item.processState === 'starting') {
    const label = tr(L('Starting', '启动中'))
    return { tone: 'working', badgeTone: 'accent', badgeLabel: label, tooltip: label }
  }
  if (item.processState === 'offline') {
    return { tone: 'idle', badgeTone: 'warn', badgeLabel: tr(L('Offline', '离线')), tooltip: tr(L('Node offline', '节点离线')) }
  }
  if (item.processState === 'error') {
    const label = tr(L('Error', '错误'))
    return { tone: 'failed', badgeTone: 'err', badgeLabel: label, tooltip: item.errorMessage ? `${label}: ${item.errorMessage}` : label }
  }
  if (item.processState === 'exited') {
    const label = tr(L('Exited', '已退出'))
    const hasCode = item.exitCode !== undefined && item.exitCode !== null
    const isErr = hasCode && item.exitCode !== 0
    const tooltip = `${label}${hasCode ? ` (exit ${item.exitCode})` : ''}${item.agentSignal.summary ? ` · ${item.agentSignal.summary}` : ''}`
    return item.unreadAttention ? { tone: isErr ? 'failed' : 'done', badgeTone: isErr ? 'err' : 'ok', badgeLabel: label, tooltip } : { tone: null, tooltip }
  }
  const signal = item.agentSignal
  const src = signal.source !== 'none' ? `${agentSignalSourceLabel(signal.source, locale)} (${signal.confidence})` : ''
  if (signal.kind === 'needs_attention') {
    const label = tr(L('Needs Attention', '待确认'))
    return { tone: 'blocked', badgeTone: 'warn', badgeLabel: label, tooltip: joinDetails([label, src, signal.summary]) }
  }
  if (signal.kind === 'working') {
    const label = tr(L('Working', '工作中'))
    return { tone: 'working', badgeTone: 'accent', badgeLabel: label, tooltip: joinDetails([label, src, signal.summary ?? item.foregroundCommand]) }
  }
  if (item.unreadAttention) {
    const label = tr(L('Done', '已完成'))
    return { tone: 'done', badgeTone: 'ok', badgeLabel: label, tooltip: joinDetails([label, signal.summary]) }
  }
  const idle = tr(L('Idle', '就绪'))
  return { tone: null, tooltip: item.foregroundCommand ? `${idle} · ${item.foregroundCommand}` : idle }
}

export function isPluginActive(plugins: ReadonlyArray<Pick<PluginSummary, 'id' | 'enabled' | 'status' | 'error'>>, pluginId: string): boolean {
  const m = plugins.find((p) => p.id === pluginId)
  return Boolean(m && m.enabled && (m.status === undefined || m.status === 'active') && m.error === undefined)
}

export function resolvePresetIcon(presetId: string, presets: readonly TerminalPreset[]): HelmxIconName {
  const match = presets.find((p) => p.id === presetId)
  if (match?.icon) return match.icon as HelmxIconName
  return presetId === 'agy' ? 'sparkles' : presetId === 'claude' ? 'bot' : presetId === 'codex' ? 'code' : 'terminal'
}

export type TerminalOverviewStatusFilter = 'all' | 'attention' | 'running' | 'unread' | 'idle' | 'exited'
export type TerminalScreenDrawerId = 'presets' | 'shortcuts' | 'shortcuts-create' | 'toolbar'

export function buildTerminalScreenTarget(params?: {
  id?: string; node?: string; cwd?: string; preset?: string; model?: string
  create?: boolean; drawer?: TerminalScreenDrawerId; presets?: boolean; shortcuts?: boolean; toolbar?: boolean
}): string {
  const base = `screen:${TERMINAL_PLUGIN_ID}/${TERMINAL_SCREEN_ID}`
  if (!params) return base
  const qs = new URLSearchParams()
  for (const k of ['id', 'node', 'cwd', 'preset', 'model', 'drawer'] as const) if (params[k]) qs.set(k, params[k]!)
  for (const k of ['create', 'presets', 'shortcuts', 'toolbar'] as const) if (params[k]) qs.set(k, '1')
  const suffix = qs.toString()
  return suffix ? `${base}?${suffix}` : base
}

export function buildChangesSplitTarget(conversationId?: number, terminalId?: string): string {
  if (conversationId !== undefined && Number.isSafeInteger(conversationId) && conversationId > 0) return `screen:builtin:changes/inspector?conv=${conversationId}`
  if (terminalId?.trim()) return `screen:builtin:changes/inspector?term=${encodeURIComponent(terminalId.trim())}`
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

export function recordRecentCwd(prev: Readonly<Record<string, string[]>>, nodeId: string, cwd: string): Record<string, string[]> {
  const cleanNode = nodeId.trim()
  const cleanCwd = normalizeClientWorkspaceCwd(cwd)
  if (cleanNode === '' || cleanCwd === '') return { ...prev }
  return { ...prev, [cleanNode]: [cleanCwd, ...(prev[cleanNode] ?? []).filter((i) => normalizeClientWorkspaceCwd(i) !== cleanCwd)].slice(0, MAX_RECENT_CWDS_PER_NODE) }
}

export const parsePersistedPresetId = (raw: unknown): string | undefined => (typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined)

export function parsePersistedModelByPreset(raw: unknown): Record<string, string> | undefined {
  const rec = asRecord(raw)
  if (!rec) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(rec)) if (k.trim() !== '' && typeof v === 'string') out[k.trim()] = v.trim()
  return out
}

export function parseRecentWorkspacesResult(raw: unknown): TerminalRecentWorkspaceItem[] {
  return parseRecordList(raw, 'items', (item) => {
    const nodeId = readTrimmed(item, 'nodeId')
    const rawCwd = readStr(item, 'cwd')
    const cwd = rawCwd !== undefined ? normalizeClientWorkspaceCwd(rawCwd) : ''
    if (!nodeId || cwd === '') return undefined
    const sources = (Array.isArray(item['sources']) ? item['sources'] : []).filter(
      (s): s is 'terminal' | 'profile' => typeof s === 'string' && VALID_WORKSPACE_SOURCES.has(s as 'terminal' | 'profile'),
    )
    return {
      nodeId, cwd, folder: readTrimmed(item, 'folder') ?? extractClientFolderName(cwd),
      sources: sources.length > 0 ? sources : ['terminal'],
      lastUsedAt: readFiniteNum(item, 'lastUsedAt', 0),
      activeTerminalCount: Math.max(0, readFiniteNum(item, 'activeTerminalCount', 0)),
    }
  })
}

export interface ProjectWorkspaceChip { key: string; nodeId: string; cwd: string; label: string; title: string }

export function buildProjectWorkspaceSuggestions(params: {
  activeNodeId: string; serverItems: readonly TerminalRecentWorkspaceItem[]; sessions?: readonly TerminalSession[]
  recentCwds: Readonly<Record<string, string[]>>; nodeNames: ReadonlyMap<string, string>; limit?: number
}): ProjectWorkspaceChip[] {
  const byKey = new Map<string, { key: string; nodeId: string; cwd: string; folder: string; rank: number; order: number }>()
  let seq = 0
  const add = (nodeIdRaw: string, cwdRaw: string, rank: number): void => {
    const nodeId = nodeIdRaw.trim()
    const cwd = normalizeClientWorkspaceCwd(cwdRaw)
    if (!nodeId || !cwd) return
    const key = `${nodeId}\0${cwd}`
    const existing = byKey.get(key)
    if (existing) { if (rank > existing.rank) existing.rank = rank; return }
    byKey.set(key, { key, nodeId, cwd, folder: extractClientFolderName(cwd), rank, order: seq++ })
  }
  for (const i of params.serverItems) add(i.nodeId, i.cwd, i.lastUsedAt > 0 ? i.lastUsedAt : 1)
  for (const s of params.sessions ?? []) if (s.desiredState !== 'closing') add(s.nodeId, s.cwd, s.createdAt > 0 ? s.createdAt : 1)
  ;(params.recentCwds[params.activeNodeId] ?? []).forEach((d, i) => add(params.activeNodeId, d, 0.5 - i * 0.001))
  for (const [nId, dirs] of Object.entries(params.recentCwds)) {
    if (nId !== params.activeNodeId) dirs.forEach((d, i) => add(nId, d, 0.2 - i * 0.001))
  }
  const ordered = Array.from(byKey.values())
    .sort((a, b) => (a.nodeId === params.activeNodeId ? 0 : 1) - (b.nodeId === params.activeNodeId ? 0 : 1) || b.rank - a.rank || a.order - b.order)
    .slice(0, params.limit ?? 12)
  const folderCounts = new Map<string, number>()
  for (const item of ordered) folderCounts.set(item.folder, (folderCounts.get(item.folder) ?? 0) + 1)
  return ordered.map((item) => {
    const base = (folderCounts.get(item.folder) ?? 0) > 1 ? extractClientParentAndFolder(item.cwd) : item.folder
    const nodeLabel = params.nodeNames.get(item.nodeId) ?? item.nodeId
    return { key: item.key, nodeId: item.nodeId, cwd: item.cwd, label: item.nodeId !== params.activeNodeId ? `${base} @ ${nodeLabel}` : base, title: `${nodeLabel} · ${item.cwd}` }
  })
}

export function resolveTerminalContextMeta(item: TerminalListItem, locale: HelmxLocale): string | undefined {
  const s = item.agentSignal.summary?.trim() || item.foregroundCommand?.trim()
  if (s) return s
  if (item.processState === 'exited') {
    return item.exitCode !== undefined && item.exitCode !== null ? `exit ${item.exitCode}` : resolveLocalizedText(L('Exited', '已退出'), locale)
  }
  if (item.processState === 'offline') return resolveLocalizedText(L('Offline', '离线'), locale)
  if (item.processState === 'error') return resolveLocalizedText(L('Error', '错误'), locale)
  return item.agentSignal.kind === 'needs_attention' ? resolveLocalizedText(L('Attention', '待确认'), locale) : undefined
}

export function parsePersistedFontSize(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined
  const r = Math.round(raw)
  return r >= TERMINAL_MIN_FONT_SIZE && r <= TERMINAL_MAX_FONT_SIZE ? r : undefined
}
export const parsePersistedBoolean = (raw: unknown): boolean | undefined => (typeof raw === 'boolean' ? raw : undefined)
export const parsePersistedKeybarVisibility = (raw: unknown): KeybarVisibilityOverride | undefined =>
  raw === 'auto' || raw === 'show' || raw === 'hide' ? raw : undefined
export const parsePersistedTerminalThemeMode = (raw: unknown): TerminalThemeMode | undefined =>
  raw === 'follow' || raw === 'light' || raw === 'dark' ? raw : undefined

export function parsePersistedCollapsedNodes(raw: unknown): Record<string, boolean> | undefined {
  const rec = asRecord(raw)
  if (!rec) return undefined
  const out: Record<string, boolean> = {}
  for (const [k, v] of Object.entries(rec)) if (typeof v === 'boolean') out[k] = v
  return out
}

export const resolveTerminalRecencyTimestamp = (item: Pick<TerminalListItem, 'lastActivityAt' | 'createdAt'>): number =>
  Math.max(item.lastActivityAt ?? 0, item.createdAt)
export const sortTerminalsByCreatedAt = (items: readonly TerminalListItem[]): TerminalListItem[] =>
  [...items].sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))

export function parseTerminalListRuntimeDetails(raw: unknown): TerminalRuntimeDetail[] {
  return parseRecordList(raw, 'items', (e) => {
    const id = readTrimmed(e, 'id')
    if (!id) return undefined
    const clients = readOptFiniteNum(e, 'attachedClients')
    const exitCodeValid = e['exitCode'] === null || (typeof e['exitCode'] === 'number' && Number.isFinite(e['exitCode']))
    return compactObj({
      id, processState: normalizeProcessState(e['processState']),
      agentSignal: e['agentSignal'] !== undefined ? parseAgentSignal(e['agentSignal']) : undefined,
      unreadAttention: readOptBool(e, 'unreadAttention'),
      attachedClients: clients !== undefined ? Math.max(0, Math.floor(clients)) : undefined,
      foregroundCommand: readNonBlank(e, 'foregroundCommand'), activeProcess: readNonBlank(e, 'activeProcess'),
      paneTitle: readNonBlank(e, 'paneTitle'), cols: readOptFiniteNum(e, 'cols'), rows: readOptFiniteNum(e, 'rows'),
      ...(exitCodeValid ? { exitCode: e['exitCode'] as number | null } : {}),
      lastActivityAt: readOptFiniteNum(e, 'lastActivityAt'), errorMessage: readNonBlank(e, 'errorMessage'), nodeOnline: readOptBool(e, 'nodeOnline'),
    })
  })
}

export function formatRelativeActivityTime(ts: number | undefined, locale: HelmxLocale, now = Date.now()): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return ''
  const sec = Math.floor(Math.max(0, now - ts) / 1000)
  if (sec < 60) return resolveLocalizedText(L('Just now', '刚刚'), locale)
  const min = Math.floor(sec / 60)
  if (min < 60) return locale === 'zh-CN' ? `${min} 分钟前` : `${min}m ago`
  const hrs = Math.floor(min / 60)
  if (hrs < 24) return locale === 'zh-CN' ? `${hrs} 小时前` : `${hrs}h ago`
  const days = Math.floor(hrs / 24)
  return days < 7 ? (locale === 'zh-CN' ? `${days} 天前` : `${days}d ago`) : formatTime(ts)
}

export const formatScrollToBottomWithCount = (count: number, locale: HelmxLocale): string => {
  const n = Math.max(1, Math.floor(count))
  return locale === 'zh-CN' ? `回到底部 (${n} 条新输出)` : `Scroll to bottom (${n} new)`
}
export const formatAttachedClientsCount = (count: number, locale: HelmxLocale): string => {
  const n = Math.max(0, Math.floor(count))
  return locale === 'zh-CN' ? `${n} 连接` : n === 1 ? '1 client' : `${n} clients`
}
export function formatTerminalFullTimestamp(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return ''
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

export interface TerminalPopoverStatusDetail { text: string; isWarn: boolean }

export function resolveTerminalPopoverStatus(item: TerminalStatusInput, locale: HelmxLocale): TerminalPopoverStatusDetail {
  const tr = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  const suffix = item.agentSignal.summary?.trim() ? ` · ${item.agentSignal.summary.trim()}` : ''
  if (item.processState === 'offline') return { text: tr(L('Node offline', '节点离线')), isWarn: true }
  if (item.processState === 'error') {
    const base = processStateLabel('error', locale)
    return { text: item.errorMessage?.trim() ? `${base}: ${item.errorMessage.trim()}` : base, isWarn: true }
  }
  if (item.processState === 'starting') return { text: processStateLabel('starting', locale), isWarn: false }
  if (item.processState === 'exited') {
    const code = item.exitCode !== undefined && item.exitCode !== null ? ` (exit ${item.exitCode})` : ''
    return { text: `${processStateLabel('exited', locale)}${code}${suffix}`, isWarn: false }
  }
  if (item.agentSignal.kind === 'needs_attention') return { text: `${tr(L('Needs Attention', '待确认'))}${suffix}`, isWarn: true }
  if (item.agentSignal.kind === 'working') return { text: `${tr(L('Working', '工作中'))}${suffix}`, isWarn: false }
  return { text: `${processStateLabel('running', locale)}${suffix}`, isWarn: false }
}

// Bilingual copy (ZERO Emoji)

const L = (en: string, zh: string): { readonly en: string; readonly 'zh-CN': string } => ({ en, 'zh-CN': zh })

export const TERMINAL_COPY = {
  screenTitle: L('Terminals', '终端'),
  newTerminal: L('New Terminal', '新建终端'),
  presets: L('Presets', '预设'),
  managePresets: L('Manage Presets', '管理预设'),
  searchTerminals: L('Filter terminals...', '筛选终端...'),
  noTerminalsTitle: L('No active terminals', '暂无活跃终端'),
  noTerminalsDesc: L('Launch a persistent terminal on any online node: tmux on Linux, macOS or WSL2, psmux on native Windows.', '在任意在线节点上启动持久化终端：Linux / macOS / WSL2 使用 tmux，原生 Windows 使用 psmux。'),
  terminalNotFoundTitle: L('Terminal not found or closed', '终端不存在或已关闭'),
  terminalNotFoundDesc: L('This terminal instance is no longer active. Return to the overview or start a new terminal.', '该终端实例已不存在或已被关闭，可以返回终端总览或新建终端。'),
  backToOverview: L('All Terminals', '终端总览'),
  closeTab: L('Close Tab', '关闭标签'),
  selectTerminalTitle: L('Select a terminal', '选择一个终端'),
  selectTerminalDesc: L('Choose a terminal from the sidebar or create a new one.', '从侧栏选择终端，或新建一个持久化终端会话。'),
  loading: L('Loading terminals...', '正在加载终端...'),
  localNode: L('Local Node', '本机节点'),
  online: L('Online', '在线'),
  offline: L('Offline', '离线'),
  redraw: L('Redraw', '刷新画面'),
  search: L('Find', '查找'),
  searchPlaceholder: L('Search terminal output...', '在终端输出中搜索...'),
  prevMatch: L('Previous match', '上一处'),
  nextMatch: L('Next match', '下一处'),
  selectText: L('Select Text', '自由选区'),
  splitChanges: L('Diff Split', '分屏 Diff'),
  openInRightSplit: L('Open in right panel', '在右侧分屏打开'),
  restart: L('Restart', '重启'),
  rename: L('Rename', '重命名'),
  closeTerminal: L('Close Terminal', '关闭终端'),
  confirmCloseTitle: L('Close terminal?', '关闭终端？'),
  confirmCloseDesc: L('This terminates the node-side multiplexer session and its running process.', '此操作将终止节点上的复用器会话及其运行中的进程。'),
  cancel: L('Cancel', '取消'),
  create: L('Create', '创建'),
  save: L('Save', '保存'),
  delete: L('Delete', '删除'),
  reconnectNow: L('Retry', '重试'),
  nodeRestartingBanner: L('Node restarting, process kept alive', '节点重启中，进程保持运行'),
  reconnectingBanner: L('Reconnecting…', '正在重连…'),
  reconnectStalledBanner: L('Connection interrupted', '连接中断'),
  connectingBanner: L('Connecting…', '正在连接…'),
  connectionErrorBanner: L('Terminal disconnected', '终端连接已断开'),
  exitedBanner: L('Process exited', '进程已退出'),
  offlineBanner: L('Node offline, will auto-reattach', '节点已离线，上线后自动恢复'),
  dismissStatusPill: L('Dismiss status notice', '收起状态提示'),
  selectOverlayTitle: L('Text Selection Mode', '自由选区模式'),
  selectOverlayHint: L('Select text natively, copy, or send directly to Helmx.', '支持原生划选、复制或一键发送到 Helmx 对话。'),
  selectAll: L('Select All', '全选'),
  copy: L('Copy', '复制'),
  copied: L('Copied', '已复制'),
  askHelmx: L('Ask Helmx', '问 Helmx'),
  exitSelectMode: L('Exit selection mode', '退出选区模式'),
  emptyOutput: L('(No terminal output yet)', '（暂无终端输出）'),
  fontSize: L('Font Size', '字体大小'),
  fontSizeIncrease: L('Increase Font Size', '放大字体'),
  fontSizeDecrease: L('Decrease Font Size', '缩小字体'),
  fontSizeReset: L('Reset Font Size', '重置字号'),
  showBottomKeybar: L('Show Bottom Keybar', '显示底部按键栏'),
  scrollToBottom: L('Scroll to bottom', '回到底部'),
  virtualKeyboard: L('Virtual Keyboard', '内置键盘'),
  customizeKeys: L('Customize Keys', '自定义按键'),
  resetKeys: L('Reset Defaults', '恢复默认'),
  addKey: L('Add Key', '添加按键'),
  keyLabel: L('Label', '按键标签'),
  keySequence: L('Sequence', '发送序列'),
  fieldNode: L('Compute Node', '计算节点'),
  fieldNodePlaceholder: L('Select a node', '选择计算节点'),
  fieldCwd: L('Working Directory', '工作目录'),
  fieldCwdPlaceholder: L('/path/to/workspace', '/path/to/workspace'),
  fieldCwdPlaceholderWindows: L('C:\\workspace\\project', 'C:\\workspace\\project'),
  fieldCwdHintWindows: L('Absolute drive (C:\\...) or UNC (\\\\server\\share\\...) path; psmux never resolves relative paths.', '须为绝对盘符路径（C:\\...）或 UNC 路径（\\\\server\\share\\...），psmux 不会解析相对路径。'),
  fieldCwdHintPosix: L('Absolute path on the node; the directory must already exist.', '节点上的绝对路径，目录必须已存在。'),
  fieldPreset: L('Preset', '启动预设'),
  fieldTitle: L('Title (optional)', '标题（可选）'),
  fieldTitlePlaceholder: L('Auto-generated from preset and folder', '留空则按预设与目录自动命名'),
  fieldEnv: L('Startup Environment Variables (optional)', '启动环境变量（可选）'),
  fieldEnvPlaceholder: L('KEY=VALUE, one per line', 'KEY=VALUE，每行一条'),
  fieldEnvHint: L('Non-secret variables only. Never enter tokens, passwords, or keys: values are persisted in plain text with the preset or terminal record and appear in action results.', '仅填写非机密变量，不要放 Token、密码、Key 等机密信息：这些值会随预设或终端记录明文持久化，并出现在动作返回值中。'),
  fieldEnvInvalid: L('Invalid environment variable line, expected KEY=VALUE', '环境变量格式错误，每行需为 KEY=VALUE'),
  probingNode: L('Probing node multiplexer & CLI availability...', '正在探测节点复用器与 CLI 可用性...'),
  nodeUnsupported: L('This node does not support persistent terminals (POSIX with tmux >= 3.0, or native Windows with psmux >= 3.4.1 / approved 3.4.0 build).', '该节点不支持持久终端（需要装有 tmux >= 3.0 的 Linux / macOS / WSL2 节点，或装有 psmux >= 3.4.1 / 白名单 3.4.0 构建的原生 Windows 节点）。'),
  backendBuildCommit: L('Commit', 'Commit'),
  backendDefaultShell: L('Shell', '默认 Shell'),
  backendArch: L('Arch', '架构'),
  installBlockedTitle: L('Terminal backend unavailable', '终端后端不可用'),
  installBlockedDescPsmux: L('Install an approved psmux build on this Windows node to create persistent terminals here.', '需要在该 Windows 节点上安装白名单 psmux 构建后，才能在此创建持久终端。'),
  installBlockedDescTmux: L('Install tmux >= 3.0 on this node to create persistent terminals here.', '需要在该节点上安装 tmux >= 3.0 后，才能在此创建持久终端。'),
  askAssistantInstall: L('Ask assistant to install', '让助理安装'),
  copyInstallGuide: L('Copy install guide', '复制安装指引'),
  installGuideCopied: L('Install guide copied', '已复制安装指引'),
  installGuideCopyFailed: L('Copy failed; use the install guide button again or paste manually.', '复制失败，请重试或手动粘贴安装指引。'),
  presetInstalled: L('Installed', '已安装'),
  presetNotFound: L('Not found', '未安装'),
  presetId: L('Preset ID', '预设 ID'),
  presetName: L('Display Name', '显示名称'),
  presetCommand: L('Command', '执行命令'),
  presetArgs: L('Arguments (one per line)', '参数（每行一个，严格 argv）'),
  presetLaunchKeep: L('Command / arguments are stored privately and not echoed back. Leave blank to keep the existing launch configuration; enter a value to replace it.', '执行命令与参数私有存储、不会回显。留空将保留现有启动配置；填写则替换。'),
  presetProbeBinary: L('Probe Binary (PATH)', '探测二进制名（PATH）'),
  presetStrategy: L('Status Strategy', '状态观测策略'),
  presetBlockedPatterns: L('Blocked Patterns (one per line)', '阻塞特征词（每行一个）'),
  presetWorkingPatterns: L('Working Patterns (one per line)', '工作特征词（每行一个）'),
  presetWorkingPatternsHint: L('Bottom-pane substrings (3..120 chars) that mark this preset as working (hot-applied to running terminals).', '底部状态区命中即判定为工作中（3..120 字符纯子串，保存后对运行中终端立即生效）。'),
  newPreset: L('New Preset', '新增预设'),
  editPreset: L('Edit Preset', '编辑预设'),
  builtinTag: L('Built-in', '内置'),
  customTag: L('Custom', '自定义'),
  unreadBadge: L('Unread', '未读'),
  workbenchEmpty: L('No terminals in this workspace yet.', '当前工作区暂无关联终端。'),
  quickLaunch: L('Quick Launch', '快速启动'),
  openFullScreen: L('Open Full Screen', '全屏打开'),
  nodeSlotTitle: L('Persistent Terminals', '持久终端'),
  nodeSlotNew: L('New Terminal Here', '在此节点新建终端'),
  nodeSlotEmpty: L('No terminals on this node.', '该节点暂无持久终端。'),
  nodeSlotManage: L('Open Workspace', '打开终端工作区'),
  settingsTitle: L('Terminal Settings', '持久终端设置'),
  settingsNote: L('Persistent terminals run inside Hub-isolated multiplexer servers (tmux on POSIX nodes, psmux on native Windows) and survive browser close and node restarts.', '持久终端运行在按 Hub 实例隔离的节点复用器服务中（POSIX 节点使用 tmux，原生 Windows 使用 psmux），关浏览器或节点重启升级均持续保活。'),
  kvActiveTerminals: L('Open Terminals', '打开的终端'),
  kvAttentionCount: L('Needs Attention', '待关注/确认'),
  kvWorkingCount: L('Working', '运行中'),
  kvPresetsCount: L('Presets', '可用预设'),
  reprobe: L('Re-probe', '重新探测'),
  scrollBottom: L('Bottom', '回底'),
  moreActions: L('More actions', '更多操作'),
  renamePlaceholder: L('Enter terminal title', '输入终端标题'),
  fieldModel: L('Model', '启动模型'),
  modelDefault: L('CLI Default', '使用 CLI 默认模型'),
  modelCustom: L('Custom model...', '自定义模型...'),
  modelCustomPlaceholder: L('Enter model ID (e.g. gemini-3-pro)', '输入模型 ID（如 gemini-3-pro）'),
  modelSearchPlaceholder: L('Filter models...', '筛选模型...'),
  refreshModels: L('Refresh model list', '刷新模型列表'),
  loadingModels: L('Probing available CLI models...', '正在探测节点可用模型...'),
  modelsStaticFallback: L('Showing curated defaults', '当前展示预设推荐列表'),
  modelsLiveSource: L('CLI', '实时'),
  modelsStaticSource: L('Preset', '预设'),
  presetModelFlag: L('Model Flag', '模型参数名'),
  presetDefaultModel: L('Default Model', '默认模型'),
  presetEnv: L('Environment Variables (one per line)', '环境变量（每行一条）'),
  presetModels: L('Model List (one per line)', '模型列表（每行一条）'),
  presetModelsPlaceholder: L('model-id | Display name', 'model-id | 显示名'),
  presetModelsHint: L('Fallback recommendations used when CLI probing fails or the node is offline. Only effective when Model Flag is set.', 'CLI 探测失败或节点离线时使用的回退推荐列表；需填写「模型参数名」后才生效。'),
  presetModelsInvalid: L('Invalid model list line, expected model-id or model-id | Display name', '模型列表格式错误，每行需为 model-id 或 model-id | 显示名'),
  extractLinks: L('Links', '提取链接'),
  extractedLinksTitle: L('Extracted Links', '终端链接'),
  filterLinksPlaceholder: L('Filter URLs or hosts...', '筛选域名或链接...'),
  noLinksTitle: L('No links found', '未检测到链接'),
  noLinksDesc: L('HTTP, HTTPS, WS, and WSS URLs printed in this terminal appear here, including soft-wrapped multi-line links.', '终端输出中的 HTTP/HTTPS/WS/WSS 链接会在此自动汇集，并支持跨行软折行拼接。'),
  noMatchingLinks: L('No matching links', '没有匹配的链接'),
  copyAllLinks: L('Copy All', '复制全部'),
  copiedAllLinks: L('Copied All', '已复制全部'),
  openLink: L('Open', '打开'),
  refreshLinks: L('Rescan terminal output', '重新扫描终端输出'),
  portForward: L('Port Forward', '一键端口转发'),
  portForwardCreated: L('Port forward active on 127.0.0.1', '端口转发已就绪：127.0.0.1'),
  portForwardConflict: L('Port forward could not be created directly; opened Port Forward manager.', '端口转发创建冲突或受限，已打开端口转发管理页。'),
  copyOnSelect: L('Copy on Select', '划词自动复制'),
  copyOnSelectHint: L('Automatically copy selected text when dragging in the terminal.', '在终端拖选文本松手后自动复制到剪贴板。'),
  pasteInsecureHint: L('Clipboard read requires HTTPS or localhost; use native paste.', '非安全上下文无法读取剪贴板，请使用系统粘贴。'),
  pasteDeniedHint: L('Clipboard read permission denied; use native paste.', '剪贴板读取权限被拒绝，请使用系统粘贴。'),
  pasteAgentCtrlVInsecureHint: L('On HTTP LAN, use Cmd+V or drag and drop files to upload.', '非 HTTPS 环境下请使用 Cmd+V 或拖放文件进行上传。'),
  attachmentUploading: L('Uploading attachment...', '正在上传附件...'),
  attachmentUploadTooLarge: L('Attachment exceeds the 50 MiB limit.', '附件大小超过 50 MiB 上限。'),
  attachmentUploadFailed: L('Failed to upload attachment', '附件上传失败'),
  attachmentDropHint: L('Drop files to upload and insert path', '松开以上传附件并插入路径'),
  attachmentDirectoryUnsupported: L('Directories cannot be uploaded directly; please archive them first.', '暂不支持直接上传文件夹，请压缩后再上传。'),
  caseSensitive: L('Match Case', '区分大小写'),
  regexMode: L('Regular Expression', '正则表达式'),
  noMatches: L('No matches', '无匹配'),
  invalidRegex: L('Invalid regex', '正则无效'),
  allTerminals: L('Terminal overview', '终端总览'),
  sidebarOverview: L('Overview', '终端总览'),
  recentTerminals: L('Recent Terminals', '最近使用的终端'),
  allNodes: L('All nodes', '全部节点'),
  nodeFilterLabel: L('Filter by node', '按节点筛选'),
  projectFilterAll: L('All projects', '全部项目'),
  projectFilterLabel: L('Filter by project', '按项目筛选'),
  noProject: L('No project', '未指定目录'),
  groupByLabel: L('Group by', '分组方式'),
  groupByStatus: L('By status', '按状态'),
  groupByProject: L('By project', '按项目'),
  groupByNode: L('By node', '按节点'),
  sectionAttention: L('Needs attention', '需处理'),
  sectionRunning: L('Running', '进行中'),
  sectionUnread: L('Unread', '最近完成'),
  sectionIdle: L('Idle', '空闲'),
  sectionExited: L('Exited', '已退出'),
  sidebarFilter: L('Filter terminals', '筛选终端'),
  collapseFilters: L('Hide filter', '收起筛选'),
  clearFilter: L('Clear filter', '清空筛选'),
  projectSlotNew: L('New terminal in this directory', '在此目录新建终端'),
  noMatchingTerminals: L('No matching terminals', '没有匹配的终端'),
  noMatchingTerminalsHint: L('Try adjusting the filters or clearing the search query.', '可尝试切换筛选条件或清空搜索关键词。'),
  resetFilters: L('Reset Filters', '重置筛选'),
  portForwardShort: L('Port Forward', '端口映射'),
  dismissLinkPrompt: L('Dismiss link prompt', '关闭链接提示'),
  metaStatus: L('Status', '状态'),
  metaTerminalId: L('Terminal ID', '终端 ID'),
  metaNode: L('Node', '节点'),
  metaCwd: L('Working dir', '工作目录'),
  metaCwdNotSet: L('Not set', '未设置'),
  metaPreset: L('Preset', '预设'),
  metaModel: L('Model', '模型'),
  metaForeground: L('Foreground', '前台进程'),
  metaPaneTitle: L('Pane title', '窗格标题'),
  metaSize: L('Size', '尺寸'),
  metaTmuxSession: L('Multiplexer session', '复用器会话'),
  metaClients: L('Clients', '连接数'),
  metaConversation: L('Conversation', '关联会话'),
  metaCreatedAt: L('Created', '创建时间'),
  metaLastActivity: L('Last activity', '最近活动'),
  allTerminalsOverview: L('Terminal overview', '终端总览'),
  clearTerminal: L('Clear Screen', '清空屏幕'),
  clearTerminalDone: L('Screen and scrollback cleared', '已清空屏幕与历史回滚'),
  clearTerminalAlternateHint: L('Alternate screen is active; redrawn display without clearing scrollback.', '当前处于全屏 TUI 模式，仅重绘画面未清空历史回滚。'),
  pruneExited: L('Clean Exited', '清理已退出'),
  pruneExitedConfirmTitle: L('Close all exited terminals?', '清理全部已退出终端？'),
  pruneExitedConfirmDesc: L('This permanently destroys exited terminals, their multiplexer sessions and saved scrollback logs.', '此操作将永久销毁全部已退出终端的复用器会话及回滚日志。'),
  statusFilterAll: L('All', '全部'),
  statusFilterAttention: L('Needs attention', '需处理'),
  statusFilterRunning: L('Running', '进行中'),
  statusFilterUnread: L('Unread', '最近完成'),
  statusFilterIdle: L('Idle', '空闲'),
  statusFilterExited: L('Exited', '已退出'),
  recentDirectories: L('Recent directories', '最近目录'),
  quickWorkspaces: L('Projects & recent directories', '常用项目与最近目录'),
  duplicateTerminal: L('Duplicate Terminal', '复制终端'),
  newFromTerminal: L('New from this config...', '以此配置新建...'),
  workbenchThisWorkspace: L('Current Workspace', '当前工作区'),
  workbenchOtherOnNode: L('Other Terminals on Node', '同节点其他终端'),
  workbenchQuickLaunch: L('Launch', '快启'),
  copyCwd: L('Copy directory', '复制目录'),
  copyTmuxSession: L('Copy multiplexer session', '复制复用器会话名'),
  copyTerminalId: L('Copy terminal ID', '复制终端 ID'),
  nodeOffline: L('Offline', '离线'),
  collapsedAttentionBadge: L('Needs attention', '有待确认终端'),
  manageShortcuts: L('Manage Shortcuts', '管理快捷键'),
  manageMobileToolbar: L('Customize Mobile Toolbar', '自定义移动工具栏'),
  keybarPolicyLabel: L('Bottom Keybar', '底部快捷按键栏'),
  keybarPolicyHint: L('Auto shows on mobile/touch screens and hides on fine-pointer desktops.', '自动模式在移动端/触屏展示、桌面端隐藏；也可强制常显或隐藏。'),
  keybarPolicyAuto: L('Auto', '自动'),
  keybarPolicyShow: L('Always Show', '始终显示'),
  keybarPolicyHide: L('Hide', '隐藏'),
  themeModeLabel: L('Terminal Theme', '终端配色'),
  themeModeHint: L('Follows the app light/dark theme by default, or pins the terminal canvas to light or dark.', '默认跟随界面浅色/深色主题，也可单独固定为浅色或深色画布。'),
  themeModeFollow: L('Follow', '跟随界面'),
  themeModeLight: L('Light', '浅色'),
  themeModeDark: L('Dark', '深色'),
} as const satisfies Record<string, LocalizedText>

const PROCESS_STATE_LABELS: Record<TerminalProcessState, LocalizedText> = {
  starting: L('Starting', '启动中'), running: L('Running', '运行中'), exited: L('Exited', '已退出'), offline: L('Offline', '离线'), error: L('Error', '异常'),
}
const AGENT_SOURCE_LABELS: Record<TerminalAgentSignalSource, LocalizedText> = {
  none: L('None', '无信号'), hook: L('CLI Hook', 'CLI Hook'), osc_bell: L('OSC / Bell', '终端通知'), tmux_meta: L('tmux Meta', 'tmux 元数据'), output_heuristic: L('Heuristic', '输出启发式'),
}

export const processStateLabel = (state: TerminalProcessState, locale: HelmxLocale): string => resolveLocalizedText(PROCESS_STATE_LABELS[state], locale)
export const agentSignalSourceLabel = (source: TerminalAgentSignalSource, locale: HelmxLocale): string => resolveLocalizedText(AGENT_SOURCE_LABELS[source], locale)
export const formatErrorMessage = (err: unknown): string =>
  err instanceof Error && err.message.trim() !== '' ? err.message : typeof err === 'string' && err.trim() !== '' ? err : 'Unexpected error'
export const formatLineTextError = (error: TerminalLineTextError, locale: HelmxLocale, head: LocalizedText): string =>
  `${resolveLocalizedText(head, locale)} (${locale === 'zh-CN' ? `第 ${error.line} 行` : `line ${error.line}`}): ${error.raw}`
export const formatEnvTextError = (error: TerminalLineTextError, locale: HelmxLocale): string =>
  formatLineTextError(error, locale, TERMINAL_COPY.fieldEnvInvalid)
