/**
 * Pure browser-safe models and runtime parsers for ACP main-conversation sessionDocs (`acp_turns`, `acp_runtime`).
 */
import type { StatusLightTone } from '@helmx/ui'
import type {
  AcpBindingSummary,
  AcpMcpStatus,
  AcpProcessState,
  AcpTurnStatus,
  AcpTurnTrace as ServerAcpTurnTrace,
  AcpTurnUsage,
} from '../session-doc-types.js'

export type { AcpMcpStatus, AcpProcessState, AcpTurnStatus, AcpTurnUsage }

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const optTrim = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)
const optNonBlank = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined)
const optNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const optInt = (v: unknown, min: number): number | undefined =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min ? v : undefined

export const ACP_TURNS_SESSION_DOC = 'acp_turns'
export const ACP_RUNTIME_SESSION_DOC = 'acp_runtime'
export const ACP_PROVIDER_PREFIX = 'acp/'
export const TIER_PREFIX = 'tier/'

export type AcpTurnTrace = Readonly<
  Pick<
    ServerAcpTurnTrace,
    | 'turnId' | 'taskId' | 'attempt' | 'agentId' | 'agentName' | 'model' | 'upstreamModelId'
    | 'thinkingLevel' | 'nodeId' | 'cwd' | 'status' | 'usage' | 'contextUsed' | 'contextSize'
    | 'lastError' | 'mcpStatus' | 'assistantTimestamp' | 'startedAt' | 'updatedAt' | 'finishedAt'
  > & { toolStepCount: number }
>
export type AcpTurnsBindingSummary = Readonly<AcpBindingSummary>
export interface AcpTurnsSessionDoc {
  readonly turns: readonly AcpTurnTrace[]
  readonly lastBinding?: AcpTurnsBindingSummary
}
export interface AcpRuntimeState extends AcpTurnsBindingSummary {
  readonly processState: AcpProcessState
  readonly activeTurn: AcpTurnTrace | null
}
export type AcpRuntimeSessionDoc = AcpRuntimeState | null
export interface ResolvedAcpModelRef {
  readonly agentId: string
  readonly modelId: string
  readonly canonicalModel: string
}
export type AcpContextPillTone = 'default' | 'warn' | 'err'
export interface AcpContextOccupancyState {
  readonly used: number
  readonly size?: number
}
export interface AcpContextPillDisplay {
  readonly text: string
  readonly tone: AcpContextPillTone
  readonly isOccupancy: boolean
  readonly showMcpWarningDot: boolean
  readonly percent?: number
  readonly usedLabel?: string
  readonly windowLabel?: string
}

const VALID_MCP_STATUSES = new Set<AcpMcpStatus>(['mounted', 'unsupported', 'hub_url_missing'])
const VALID_PROCESS_STATES = new Set<AcpProcessState>(['running', 'awaiting_ask', 'warm', 'standby'])
const VALID_TURN_STATUSES = new Set<AcpTurnStatus>(['running', 'awaiting_ask', 'completed', 'failed', 'aborted'])
const parseMcpStatus = (raw: unknown): AcpMcpStatus | undefined =>
  typeof raw === 'string' && VALID_MCP_STATUSES.has(raw as AcpMcpStatus) ? (raw as AcpMcpStatus) : undefined

function parseAcpUsage(raw: unknown): AcpTurnUsage | undefined {
  if (!isRec(raw)) return undefined
  const inputTokens = optNum(raw['inputTokens'])
  const outputTokens = optNum(raw['outputTokens'])
  const totalTokens = optNum(raw['totalTokens'])
  if (inputTokens === undefined || outputTokens === undefined || totalTokens === undefined) return undefined
  const cacheReadTokens = optNum(raw['cacheReadTokens'])
  const cacheWriteTokens = optNum(raw['cacheWriteTokens'])
  const thoughtTokens = optNum(raw['thoughtTokens'])
  return {
    inputTokens,
    outputTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    totalTokens,
  }
}

function parseAcpBindingSummary(raw: unknown): AcpTurnsBindingSummary | undefined {
  if (!isRec(raw)) return undefined
  const agentId = optTrim(raw['agentId'])
  const mcpStatus = parseMcpStatus(raw['mcpStatus'])
  if (!agentId || !mcpStatus) return undefined
  const contextUsed = optInt(raw['contextUsed'], 0)
  const contextSize = optInt(raw['contextSize'], 1)
  return {
    agentId,
    agentName: optTrim(raw['agentName']) ?? agentId,
    nodeId: optTrim(raw['nodeId']) ?? 'local',
    cwd: optTrim(raw['cwd']) ?? '',
    mcpStatus,
    ...(contextUsed !== undefined ? { contextUsed } : {}),
    ...(contextSize !== undefined ? { contextSize } : {}),
    updatedAt: optNum(raw['updatedAt']) ?? 0,
  }
}

export function parseAcpTurnTrace(raw: unknown): AcpTurnTrace | undefined {
  if (!isRec(raw)) return undefined
  const turnId = optTrim(raw['turnId'])
  const taskId = optNum(raw['taskId'])
  const agentId = optTrim(raw['agentId'])
  const model = optTrim(raw['model'])
  const statusRaw = raw['status']
  if (!turnId || taskId === undefined || !agentId || !model || typeof statusRaw !== 'string' || !VALID_TURN_STATUSES.has(statusRaw as AcpTurnStatus)) {
    return undefined
  }
  const startedAt = optNum(raw['startedAt']) ?? 0
  const thinkingLevel = optTrim(raw['thinkingLevel'])
  const usage = parseAcpUsage(raw['usage'])
  const contextUsed = optInt(raw['contextUsed'], 0)
  const contextSize = optInt(raw['contextSize'], 1)
  const lastError = optNonBlank(raw['lastError'])
  const finishedAt = optNum(raw['finishedAt'])
  return {
    turnId,
    taskId,
    attempt: optNum(raw['attempt']) ?? 1,
    agentId,
    agentName: optTrim(raw['agentName']) ?? agentId,
    model,
    upstreamModelId: optTrim(raw['upstreamModelId']) ?? '',
    ...(thinkingLevel ? { thinkingLevel } : {}),
    nodeId: optTrim(raw['nodeId']) ?? 'local',
    cwd: optTrim(raw['cwd']) ?? '',
    status: statusRaw as AcpTurnStatus,
    toolStepCount: Array.isArray(raw['toolSteps']) ? raw['toolSteps'].length : 0,
    ...(usage ? { usage } : {}),
    ...(contextUsed !== undefined ? { contextUsed } : {}),
    ...(contextSize !== undefined ? { contextSize } : {}),
    ...(lastError ? { lastError } : {}),
    mcpStatus: parseMcpStatus(raw['mcpStatus']) ?? 'unsupported',
    assistantTimestamp: optNum(raw['assistantTimestamp']) ?? 0,
    startedAt,
    updatedAt: optNum(raw['updatedAt']) ?? startedAt,
    ...(finishedAt !== undefined ? { finishedAt } : {}),
  }
}

export function parseAcpTurnsDoc(raw: unknown): AcpTurnsSessionDoc | null {
  if (!isRec(raw)) return null
  const turns = Array.isArray(raw['turns']) ? raw['turns'].map(parseAcpTurnTrace).filter((t): t is AcpTurnTrace => t !== undefined) : []
  const lastBinding = parseAcpBindingSummary(raw['lastBinding'])
  return { turns, ...(lastBinding ? { lastBinding } : {}) }
}

export function parseAcpRuntimeDoc(raw: unknown): AcpRuntimeSessionDoc {
  if (!isRec(raw)) return null
  const binding = parseAcpBindingSummary(raw)
  const state = raw['processState']
  if (!binding || typeof state !== 'string' || !VALID_PROCESS_STATES.has(state as AcpProcessState)) return null
  return { ...binding, processState: state as AcpProcessState, activeTurn: parseAcpTurnTrace(raw['activeTurn']) ?? null }
}

export function resolveEffectiveAcpModel(
  rawModel: string | undefined,
  tiers: ReadonlyArray<{ id: string; model: string }> | undefined,
): ResolvedAcpModelRef | null {
  let resolved = rawModel?.trim() ?? ''
  if (!resolved) return null
  if (resolved.startsWith(TIER_PREFIX)) {
    const tier = tiers?.find((item) => item.id === resolved.slice(TIER_PREFIX.length))
    if (!tier) return null
    resolved = tier.model.trim()
  }
  if (!resolved.startsWith(ACP_PROVIDER_PREFIX)) return null
  const rest = resolved.slice(ACP_PROVIDER_PREFIX.length)
  const slashIdx = rest.indexOf('/')
  if (slashIdx <= 0 || slashIdx >= rest.length - 1) return null
  return { agentId: rest.slice(0, slashIdx), modelId: rest.slice(slashIdx + 1), canonicalModel: resolved }
}

const PROCESS_STATE_TONE: Record<AcpProcessState, StatusLightTone> = {
  running: 'working',
  awaiting_ask: 'blocked',
  warm: 'done',
  standby: 'idle',
}
export const acpProcessStateTone = (state: AcpProcessState): StatusLightTone => PROCESS_STATE_TONE[state]

export function formatAcpContextTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0'
  if (count < 1000) return String(Math.round(count))
  if (count < 100_000) return `${(count / 1000).toFixed(1).replace(/\.0$/, '')}k`
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`
  if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  return `${Math.round(count / 1_000_000)}M`
}

export const toneForAcpContextPercent = (percent: number): AcpContextPillTone =>
  percent > 90 ? 'err' : percent > 70 ? 'warn' : 'default'

export function resolveAcpContextOccupancy(
  runtime: AcpRuntimeState | null,
  activeTurn: AcpTurnTrace | null,
  lastBinding: AcpTurnsBindingSummary | null,
): AcpContextOccupancyState | null {
  for (const src of [runtime, activeTurn, lastBinding]) {
    if (src?.contextUsed !== undefined) {
      return src.contextSize !== undefined ? { used: src.contextUsed, size: src.contextSize } : { used: src.contextUsed }
    }
  }
  return null
}

/**
 * Quiet Surface trigger rule: ordinary reported occupancy collapses to an icon-only entry (reading kept in
 * `aria-label` / `title` and the popover); capacity tones and a missing Hub MCP URL keep the textual hint.
 */
export const isQuietAcpContextPill = (display: AcpContextPillDisplay): boolean =>
  display.tone === 'default' && display.isOccupancy && !display.showMcpWarningDot

export function resolveAcpContextPillDisplay(
  occupancy: AcpContextOccupancyState | null,
  mcpStatus: AcpMcpStatus | undefined,
  mcpMissingPillLabel: string,
): AcpContextPillDisplay | null {
  const mcpMissing = mcpStatus === 'hub_url_missing'
  if (occupancy && occupancy.size !== undefined && occupancy.size > 0) {
    const percent = (occupancy.used / occupancy.size) * 100
    const usedLabel = formatAcpContextTokens(occupancy.used)
    const windowLabel = formatAcpContextTokens(occupancy.size)
    return {
      text: `${percent.toFixed(1)}%/${windowLabel}`,
      tone: toneForAcpContextPercent(percent),
      isOccupancy: true,
      showMcpWarningDot: mcpMissing,
      percent,
      usedLabel,
      windowLabel,
    }
  }
  if (occupancy && occupancy.used > 0) {
    const usedLabel = formatAcpContextTokens(occupancy.used)
    return { text: usedLabel, tone: 'default', isOccupancy: true, showMcpWarningDot: mcpMissing, usedLabel }
  }
  return mcpMissing ? { text: mcpMissingPillLabel, tone: 'warn', isOccupancy: false, showMcpWarningDot: false } : null
}
