/**
 * Pure data models and helpers for `builtin:port-forward` client UI
 * (Fast Refresh friendly; zero runtime `@helmx/protocol` imports).
 */
import type { NodeInfo } from '@helmx/protocol/browser'
import { DEFAULT_HELMX_LOCALE, resolveLocalizedText, type HelmxLocale, type SelectOption, type StatusLightTone } from '@helmx/ui'
import type { PortForwardListenerState, PortForwardRule, PortForwardRuntimeEntry } from '../contracts.js'

export type { PortForwardListenerState, PortForwardRule, PortForwardRuntimeEntry }

export const PF_PLUGIN_ID = 'builtin:port-forward'
export const PF_SCREEN_ID = 'main'
export const PF_RULES_DOC = 'rules'
export const PF_RUNTIME_DOC = 'runtime'
const RESERVED_HUB_PORTS = new Set([3000, 3001, 3002, 3101, 3102, 3201, 3202])

export type PortForwardViewStatusKind = 'active_traffic' | 'listening' | 'waiting_node' | 'error' | 'stopped'
export type StatusFilter = 'all' | 'active' | 'stopped' | 'error'
export type DraftValidationErrorCode =
  | 'node_required' | 'listen_host_invalid' | 'listen_port_invalid'
  | 'target_host_invalid' | 'target_port_invalid' | 'public_bind_disabled'

export interface SynthesizedPortForwardRow extends PortForwardRule, PortForwardRuntimeEntry {
  statusKind: PortForwardViewStatusKind
  displayTone: StatusLightTone
  nodeOnline: boolean | undefined
  nodeKnown: boolean | undefined
  listenAddr: string
  targetAddr: string
}

export interface PortForwardStatusCounts {
  all: number; active: number; stopped: number; error: number; activeConnections: number; enabled: number
}

export interface PortForwardDraftForm {
  name: string; nodeId: string; listenHost: string; listenPort: string; targetHost: string; targetPort: string; enabled: boolean
}

export type ValidatedDraftResult =
  | { ok: true; payload: { name?: string; nodeId: string; listenHost: string; listenPort: number; targetHost: string; targetPort: number; enabled: boolean } }
  | { ok: false; errorCode: DraftValidationErrorCode }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const asStr = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
const asNum = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined)
const asFinite = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

export const formatEndpoint = (host: string, port: number): string =>
  host.includes(':') && !host.startsWith('[') ? `[${host}]:${port}` : `${host}:${port}`

export function parseRulesDoc(raw: unknown): PortForwardRule[] {
  if (!isRecord(raw) || !Array.isArray(raw['items'])) return []
  const out: PortForwardRule[] = []
  for (const item of raw['items']) {
    if (!isRecord(item)) continue
    const id = asStr(item['id']), name = asStr(item['name']), nodeId = asStr(item['nodeId'])
    const listenHost = asStr(item['listenHost']), targetHost = asStr(item['targetHost'])
    const listenPort = asNum(item['listenPort']), targetPort = asNum(item['targetPort'])
    if (!id || name === undefined || nodeId === undefined || listenHost === undefined || listenPort === undefined || targetHost === undefined || targetPort === undefined) continue
    out.push({
      id, name, nodeId, listenHost, listenPort, targetHost, targetPort,
      enabled: item['enabled'] === true, createdAt: asNum(item['createdAt']) ?? 0, updatedAt: asNum(item['updatedAt']) ?? 0,
    })
  }
  return out
}

export function parseRuntimeDoc(raw: unknown): Record<string, PortForwardRuntimeEntry> {
  if (!isRecord(raw) || !isRecord(raw['byId'])) return {}
  const out: Record<string, PortForwardRuntimeEntry> = {}
  for (const [id, entry] of Object.entries(raw['byId'])) {
    if (!isRecord(entry)) continue
    const state = entry['listenerState']
    const listenerState: PortForwardListenerState = state === 'listening' || state === 'error' ? state : 'stopped'
    const lastError = asStr(entry['lastError']), startedAt = asFinite(entry['startedAt'])
    out[id] = {
      listenerState,
      activeConnections: asFinite(entry['activeConnections']) ?? 0,
      totalConnections: asFinite(entry['totalConnections']) ?? 0,
      ...(lastError ? { lastError } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
    }
  }
  return out
}

const STATUS_TONE: Record<PortForwardViewStatusKind, StatusLightTone> = {
  error: 'failed', active_traffic: 'working', waiting_node: 'blocked', listening: 'done', stopped: 'idle',
}

export function synthesizeMappingRow(
  rule: PortForwardRule,
  runtimeById: Readonly<Record<string, PortForwardRuntimeEntry>>,
  nodes: ReadonlyArray<NodeInfo> | undefined,
): SynthesizedPortForwardRow {
  const rt = runtimeById[rule.id] ?? { listenerState: 'stopped' as const, activeConnections: 0, totalConnections: 0 }
  const matchedNode = nodes?.find((n) => n.id === rule.nodeId)
  const nodeKnown = nodes === undefined ? undefined : matchedNode !== undefined
  const nodeOnline = nodes === undefined ? undefined : matchedNode ? matchedNode.online : false
  const statusKind: PortForwardViewStatusKind =
    rt.listenerState === 'error' ? 'error'
      : rt.listenerState !== 'listening' ? 'stopped'
        : rt.activeConnections > 0 ? 'active_traffic'
          : nodeOnline === false ? 'waiting_node' : 'listening'
  return {
    ...rule, ...rt, statusKind, displayTone: STATUS_TONE[statusKind], nodeOnline, nodeKnown,
    listenAddr: formatEndpoint(rule.listenHost, rule.listenPort),
    targetAddr: formatEndpoint(rule.targetHost, rule.targetPort),
  }
}

export function countRulesByStatus(rows: ReadonlyArray<SynthesizedPortForwardRow>): PortForwardStatusCounts {
  const counts: PortForwardStatusCounts = { all: rows.length, active: 0, stopped: 0, error: 0, activeConnections: 0, enabled: 0 }
  for (const row of rows) {
    if (row.listenerState === 'listening') counts.active += 1
    else if (row.listenerState === 'error') counts.error += 1
    else counts.stopped += 1
    counts.activeConnections += row.activeConnections
    if (row.enabled) counts.enabled += 1
  }
  return counts
}

const FILTER_STATE: Record<Exclude<StatusFilter, 'all'>, PortForwardListenerState> = {
  active: 'listening', stopped: 'stopped', error: 'error',
}

export function filterMappingRows(
  rows: ReadonlyArray<SynthesizedPortForwardRow>,
  filters: { query: string; statusFilter: StatusFilter; nodeFilter: string },
): SynthesizedPortForwardRow[] {
  const q = filters.query.trim().toLowerCase()
  const nodeFilter = filters.nodeFilter.trim()
  const wantedState = filters.statusFilter === 'all' ? undefined : FILTER_STATE[filters.statusFilter]
  return rows.filter((row) => {
    if (nodeFilter && row.nodeId !== nodeFilter) return false
    if (wantedState !== undefined && row.listenerState !== wantedState) return false
    return !q || [row.name, row.nodeId, row.listenAddr, row.targetAddr, row.lastError ?? ''].some((s) => s.toLowerCase().includes(q))
  })
}

export function isLoopbackHostInput(rawHost: string): boolean {
  const trimmed = rawHost.trim().toLowerCase()
  if (trimmed === '') return true
  const unwrapped = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed
  return unwrapped === '127.0.0.1' || unwrapped === '::1' || unwrapped === 'localhost'
}

function normalizeDraftHost(raw: string, fallback: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return fallback
  if (trimmed.length > 255 || /\s|[\u0000-\u001f\u007f]|[/?#@]/.test(trimmed) || trimmed === '*') return null
  const host = trimmed.startsWith('[') ? (trimmed.endsWith(']') && trimmed.length > 2 ? trimmed.slice(1, -1) : null) : trimmed
  if (!host || host.includes('[') || host.includes(']')) return null
  const colons = (host.match(/:/g) ?? []).length
  if (colons === 1 || (colons >= 2 && !/^[0-9a-fA-F:.%_-]+$/.test(host)) || (colons === 0 && !/^[A-Za-z0-9._-]+$/.test(host))) return null
  return host
}

function parseDraftPort(raw: string, checkReserved: boolean): number | null {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const num = Number(trimmed)
  return Number.isSafeInteger(num) && num >= 1 && num <= 65535 && !(checkReserved && RESERVED_HUB_PORTS.has(num)) ? num : null
}

export function validateDraftForm(draft: PortForwardDraftForm, allowPublicBind: boolean): ValidatedDraftResult {
  const nodeId = draft.nodeId.trim()
  if (!nodeId || /\s|[\u0000-\u001f\u007f]/.test(nodeId)) return { ok: false, errorCode: 'node_required' }
  const listenHost = normalizeDraftHost(draft.listenHost, '127.0.0.1')
  if (listenHost === null) return { ok: false, errorCode: 'listen_host_invalid' }
  if (!allowPublicBind && !isLoopbackHostInput(listenHost)) return { ok: false, errorCode: 'public_bind_disabled' }
  const listenPort = parseDraftPort(draft.listenPort, true)
  if (listenPort === null) return { ok: false, errorCode: 'listen_port_invalid' }
  const targetHost = normalizeDraftHost(draft.targetHost, '127.0.0.1')
  if (targetHost === null) return { ok: false, errorCode: 'target_host_invalid' }
  const targetPort = parseDraftPort(draft.targetPort, false)
  if (targetPort === null) return { ok: false, errorCode: 'target_port_invalid' }
  const name = draft.name.trim()
  return { ok: true, payload: { ...(name ? { name } : {}), nodeId, listenHost, listenPort, targetHost, targetPort, enabled: draft.enabled } }
}

export const createEmptyDraft = (defaultNodeId = 'local'): PortForwardDraftForm => ({
  name: '', nodeId: defaultNodeId.trim() || 'local', listenHost: '127.0.0.1', listenPort: '', targetHost: '127.0.0.1', targetPort: '', enabled: true,
})

export const ruleToDraft = (rule: PortForwardRule): PortForwardDraftForm => ({
  name: rule.name, nodeId: rule.nodeId, listenHost: rule.listenHost, listenPort: String(rule.listenPort),
  targetHost: rule.targetHost, targetPort: String(rule.targetPort), enabled: rule.enabled,
})

export function buildNodeSelectOptions(
  nodes: ReadonlyArray<NodeInfo> | undefined,
  currentNodeId: string,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): SelectOption<string>[] {
  const online = resolveLocalizedText({ en: 'Online', 'zh-CN': '在线' }, locale)
  const offline = resolveLocalizedText({ en: 'Offline', 'zh-CN': '离线' }, locale)
  const unknown = resolveLocalizedText({ en: 'Unknown', 'zh-CN': '未知' }, locale)
  const current = currentNodeId.trim()
  if (nodes === undefined) return current ? [{ value: current, label: current }] : []
  const options: SelectOption<string>[] = nodes.map((n) => ({
    value: n.id, label: `${n.id}${n.hostname ? ` · ${n.hostname}` : ''} (${n.online ? online : offline})`,
  }))
  if (current && !nodes.some((n) => n.id === current)) options.push({ value: current, label: `${current} (${unknown})` })
  return options
}

export function buildScreenTarget(params: { node?: string; edit?: string; create?: boolean }): string {
  const search = new URLSearchParams()
  if (params.node?.trim()) search.set('node', params.node.trim())
  if (params.edit?.trim()) search.set('edit', params.edit.trim())
  if (params.create === true) search.set('create', '1')
  const qs = search.toString()
  const base = `screen:${PF_PLUGIN_ID}/${PF_SCREEN_ID}`
  return qs ? `${base}?${qs}` : base
}
