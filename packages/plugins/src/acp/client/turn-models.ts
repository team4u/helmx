/**
 * Pure browser-safe models and runtime parsers for ACP main-conversation
 * sessionDocs (`acp_turns` and `acp_runtime`).
 * Zero Node imports, zero runtime `@helmx/protocol` imports, Fast Refresh safe.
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

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
const optTrim = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
const optNonBlank = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() !== '' ? v : undefined
const optNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const optNonNegInt = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined
const optPosInt = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : undefined
const opt = <K extends string, V>(k: K, v: V | undefined): Partial<Record<K, V>> =>
  v !== undefined ? ({ [k]: v } as Record<K, V>) : {}

function parseAcpUsage(raw: unknown): AcpTurnUsage | undefined {
  if (!isPlainRecord(raw)) return undefined
  const inputTokens = optNum(raw['inputTokens'])
  const outputTokens = optNum(raw['outputTokens'])
  const totalTokens = optNum(raw['totalTokens'])
  if (inputTokens === undefined || outputTokens === undefined || totalTokens === undefined) return undefined
  return {
    inputTokens,
    outputTokens,
    ...opt('cacheReadTokens', optNum(raw['cacheReadTokens'])),
    ...opt('cacheWriteTokens', optNum(raw['cacheWriteTokens'])),
    ...opt('thoughtTokens', optNum(raw['thoughtTokens'])),
    totalTokens,
  }
}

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

const VALID_MCP_STATUSES = new Set<AcpMcpStatus>(['mounted', 'unsupported', 'hub_url_missing'])
const VALID_PROCESS_STATES = new Set<AcpProcessState>(['running', 'awaiting_ask', 'warm', 'standby'])
const VALID_TURN_STATUSES = new Set<AcpTurnStatus>(['running', 'awaiting_ask', 'completed', 'failed', 'aborted'])

const parseMcpStatus = (raw: unknown): AcpMcpStatus | undefined =>
  typeof raw === 'string' && VALID_MCP_STATUSES.has(raw as AcpMcpStatus) ? (raw as AcpMcpStatus) : undefined

function parseAcpBindingSummary(raw: unknown): AcpTurnsBindingSummary | undefined {
  if (!isPlainRecord(raw)) return undefined
  const agentId = optTrim(raw['agentId'])
  const agentName = optTrim(raw['agentName']) ?? agentId
  const mcpStatus = parseMcpStatus(raw['mcpStatus'])
  if (agentId === undefined || agentName === undefined || mcpStatus === undefined) return undefined
  return {
    agentId,
    agentName,
    nodeId: optTrim(raw['nodeId']) ?? 'local',
    cwd: optTrim(raw['cwd']) ?? '',
    mcpStatus,
    ...opt('contextUsed', optNonNegInt(raw['contextUsed'])),
    ...opt('contextSize', optPosInt(raw['contextSize'])),
    updatedAt: optNum(raw['updatedAt']) ?? 0,
  }
}

export function parseAcpTurnTrace(raw: unknown): AcpTurnTrace | undefined {
  if (!isPlainRecord(raw)) return undefined
  const turnId = optTrim(raw['turnId'])
  const taskId = optNum(raw['taskId'])
  const agentId = optTrim(raw['agentId'])
  const agentName = optTrim(raw['agentName']) ?? agentId
  const model = optTrim(raw['model'])
  const statusRaw = raw['status']
  if (
    turnId === undefined ||
    taskId === undefined ||
    agentId === undefined ||
    agentName === undefined ||
    model === undefined ||
    typeof statusRaw !== 'string' ||
    !VALID_TURN_STATUSES.has(statusRaw as AcpTurnStatus)
  ) {
    return undefined
  }
  const startedAt = optNum(raw['startedAt']) ?? 0
  return {
    turnId,
    taskId,
    attempt: optNum(raw['attempt']) ?? 1,
    agentId,
    agentName,
    model,
    upstreamModelId: optTrim(raw['upstreamModelId']) ?? '',
    ...opt('thinkingLevel', optTrim(raw['thinkingLevel'])),
    nodeId: optTrim(raw['nodeId']) ?? 'local',
    cwd: optTrim(raw['cwd']) ?? '',
    status: statusRaw as AcpTurnStatus,
    toolStepCount: Array.isArray(raw['toolSteps']) ? raw['toolSteps'].length : 0,
    ...opt('usage', parseAcpUsage(raw['usage'])),
    ...opt('contextUsed', optNonNegInt(raw['contextUsed'])),
    ...opt('contextSize', optPosInt(raw['contextSize'])),
    ...opt('lastError', optNonBlank(raw['lastError'])),
    mcpStatus: parseMcpStatus(raw['mcpStatus']) ?? 'unsupported',
    assistantTimestamp: optNum(raw['assistantTimestamp']) ?? 0,
    startedAt,
    updatedAt: optNum(raw['updatedAt']) ?? startedAt,
    ...opt('finishedAt', optNum(raw['finishedAt'])),
  }
}

export function parseAcpTurnsDoc(raw: unknown): AcpTurnsSessionDoc | null {
  if (!isPlainRecord(raw)) return null
  const turns: AcpTurnTrace[] = []
  if (Array.isArray(raw['turns'])) {
    for (const item of raw['turns']) {
      const parsed = parseAcpTurnTrace(item)
      if (parsed !== undefined) turns.push(parsed)
    }
  }
  const lastBinding = parseAcpBindingSummary(raw['lastBinding'])
  return {
    turns,
    ...(lastBinding !== undefined ? { lastBinding } : {}),
  }
}

export function parseAcpRuntimeDoc(raw: unknown): AcpRuntimeSessionDoc {
  if (!isPlainRecord(raw)) return null
  const binding = parseAcpBindingSummary(raw)
  const processStateRaw = raw['processState']
  if (
    binding === undefined ||
    typeof processStateRaw !== 'string' ||
    !VALID_PROCESS_STATES.has(processStateRaw as AcpProcessState)
  ) {
    return null
  }
  const activeTurn =
    raw['activeTurn'] !== null && raw['activeTurn'] !== undefined
      ? (parseAcpTurnTrace(raw['activeTurn']) ?? null)
      : null
  return {
    ...binding,
    processState: processStateRaw as AcpProcessState,
    activeTurn,
  }
}

export function resolveEffectiveAcpModel(
  rawModel: string | undefined,
  tiers: ReadonlyArray<{ id: string; model: string }> | undefined,
): ResolvedAcpModelRef | null {
  const trimmed = rawModel?.trim() ?? ''
  if (trimmed === '') return null
  let resolved = trimmed
  if (resolved.startsWith(TIER_PREFIX)) {
    const tierId = resolved.slice(TIER_PREFIX.length)
    const tier = tiers?.find((item) => item.id === tierId)
    if (tier === undefined) return null
    resolved = tier.model.trim()
  }
  if (!resolved.startsWith(ACP_PROVIDER_PREFIX)) return null
  const rest = resolved.slice(ACP_PROVIDER_PREFIX.length)
  const slashIdx = rest.indexOf('/')
  if (slashIdx <= 0 || slashIdx >= rest.length - 1) return null
  const agentId = rest.slice(0, slashIdx)
  const modelId = rest.slice(slashIdx + 1)
  return { agentId, modelId, canonicalModel: resolved }
}

export function acpProcessStateTone(state: AcpProcessState): StatusLightTone {
  switch (state) {
    case 'running':
      return 'working'
    case 'awaiting_ask':
      return 'blocked'
    case 'warm':
      return 'done'
    case 'standby':
      return 'idle'
  }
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

/** Format context token counts cleanly (`850`, `24.5k`, `200k`, `1M`, `1.5M`, `10M`). */
export function formatAcpContextTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0'
  if (count < 1000) return String(Math.round(count))
  if (count < 100_000) return `${(count / 1000).toFixed(1).replace(/\.0$/, '')}k`
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`
  if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  return `${Math.round(count / 1_000_000)}M`
}

export function toneForAcpContextPercent(percent: number): AcpContextPillTone {
  if (percent > 90) return 'err'
  if (percent > 70) return 'warn'
  return 'default'
}

/**
 * Resolve ACP context occupancy with strict precedence:
 * live `acp_runtime` -> `acp_runtime.activeTurn` -> `acp_turns.lastBinding`.
 */
export function resolveAcpContextOccupancy(
  runtime: AcpRuntimeState | null,
  activeTurn: AcpTurnTrace | null,
  lastBinding: AcpTurnsBindingSummary | null,
): AcpContextOccupancyState | null {
  if (runtime?.contextUsed !== undefined) {
    return runtime.contextSize !== undefined
      ? { used: runtime.contextUsed, size: runtime.contextSize }
      : { used: runtime.contextUsed }
  }
  if (activeTurn?.contextUsed !== undefined) {
    return activeTurn.contextSize !== undefined
      ? { used: activeTurn.contextUsed, size: activeTurn.contextSize }
      : { used: activeTurn.contextUsed }
  }
  if (lastBinding?.contextUsed !== undefined) {
    return lastBinding.contextSize !== undefined
      ? { used: lastBinding.contextUsed, size: lastBinding.contextSize }
      : { used: lastBinding.contextUsed }
  }
  return null
}

/**
 * Quiet Surface pill display resolver for `AcpComposerStatus`:
 * - `{ used, size > 0 }` -> `2.3%/1M` (`>70%` warn, `>90%` err)
 * - `{ used > 0 }` without window -> `24.5k` (`default`)
 * - no occupancy + `mcpStatus === 'hub_url_missing'` -> warning pill (`warn`)
 * - otherwise -> `null` (zero noise on status bar).
 */
export function resolveAcpContextPillDisplay(
  occupancy: AcpContextOccupancyState | null,
  mcpStatus: AcpMcpStatus | undefined,
  mcpMissingPillLabel: string,
): AcpContextPillDisplay | null {
  const mcpMissing = mcpStatus === 'hub_url_missing'
  if (occupancy !== null && occupancy.size !== undefined && occupancy.size > 0) {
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
  if (occupancy !== null && occupancy.used > 0) {
    const usedLabel = formatAcpContextTokens(occupancy.used)
    return {
      text: usedLabel,
      tone: 'default',
      isOccupancy: true,
      showMcpWarningDot: mcpMissing,
      usedLabel,
    }
  }
  if (mcpMissing) {
    return {
      text: mcpMissingPillLabel,
      tone: 'warn',
      isOccupancy: false,
      showMcpWarningDot: false,
    }
  }
  return null
}
