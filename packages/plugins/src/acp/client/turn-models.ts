/**
 * Pure browser-safe models and runtime parsers for ACP main-conversation
 * sessionDocs (`acp_turns` and `acp_runtime`).
 * Zero Node imports, zero runtime `@helmx/protocol` imports, Fast Refresh safe.
 */
import type { StatusLightTone } from '@helmx/ui'

export interface AcpTurnUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  thoughtTokens?: number
  totalTokens: number
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readOptionalNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed !== '' ? trimmed : undefined
}

function readOptionalNonBlankRawString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function readOptionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function parseAcpUsage(raw: unknown): AcpTurnUsage | undefined {
  if (!isPlainRecord(raw)) return undefined
  const inputTokens = readOptionalFiniteNumber(raw['inputTokens'])
  const outputTokens = readOptionalFiniteNumber(raw['outputTokens'])
  const totalTokens = readOptionalFiniteNumber(raw['totalTokens'])
  if (inputTokens === undefined || outputTokens === undefined || totalTokens === undefined) {
    return undefined
  }
  const cacheReadTokens = readOptionalFiniteNumber(raw['cacheReadTokens'])
  const cacheWriteTokens = readOptionalFiniteNumber(raw['cacheWriteTokens'])
  const thoughtTokens = readOptionalFiniteNumber(raw['thoughtTokens'])
  return {
    inputTokens,
    outputTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    totalTokens,
  }
}

export const ACP_TURNS_SESSION_DOC = 'acp_turns'
export const ACP_RUNTIME_SESSION_DOC = 'acp_runtime'
export const ACP_PROVIDER_PREFIX = 'acp/'
export const TIER_PREFIX = 'tier/'

export type AcpMcpStatus = 'mounted' | 'unsupported' | 'hub_url_missing'
export type AcpProcessState = 'running' | 'awaiting_ask' | 'warm' | 'standby'
export type AcpTurnStatus = 'running' | 'awaiting_ask' | 'completed' | 'failed' | 'aborted'

export interface AcpTurnTrace {
  readonly turnId: string
  readonly taskId: number
  readonly attempt: number
  readonly agentId: string
  readonly agentName: string
  readonly model: string
  readonly upstreamModelId: string
  readonly thinkingLevel?: string
  readonly nodeId: string
  readonly cwd: string
  readonly status: AcpTurnStatus
  readonly toolStepCount: number
  readonly usage?: AcpTurnUsage
  readonly contextUsed?: number
  readonly contextSize?: number
  readonly lastError?: string
  readonly mcpStatus: AcpMcpStatus
  readonly assistantTimestamp: number
  readonly startedAt: number
  readonly updatedAt: number
  readonly finishedAt?: number
}

export interface AcpTurnsBindingSummary {
  readonly agentId: string
  readonly agentName: string
  readonly nodeId: string
  readonly cwd: string
  readonly mcpStatus: AcpMcpStatus
  readonly contextUsed?: number
  readonly contextSize?: number
  readonly updatedAt: number
}

export interface AcpTurnsSessionDoc {
  readonly turns: readonly AcpTurnTrace[]
  readonly lastBinding?: AcpTurnsBindingSummary
}

export interface AcpRuntimeState {
  readonly agentId: string
  readonly agentName: string
  readonly nodeId: string
  readonly cwd: string
  readonly processState: AcpProcessState
  readonly mcpStatus: AcpMcpStatus
  readonly contextUsed?: number
  readonly contextSize?: number
  readonly activeTurn: AcpTurnTrace | null
  readonly updatedAt: number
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

function readOptionalNonNegSafeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function readOptionalPosSafeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function parseMcpStatus(raw: unknown): AcpMcpStatus | undefined {
  return typeof raw === 'string' && VALID_MCP_STATUSES.has(raw as AcpMcpStatus)
    ? (raw as AcpMcpStatus)
    : undefined
}

function parseAcpBindingSummary(raw: unknown): AcpTurnsBindingSummary | undefined {
  if (!isPlainRecord(raw)) return undefined
  const agentId = readOptionalNonEmptyString(raw['agentId'])
  const agentName = readOptionalNonEmptyString(raw['agentName']) ?? agentId
  const nodeId = readOptionalNonEmptyString(raw['nodeId']) ?? 'local'
  const cwd = readOptionalNonEmptyString(raw['cwd']) ?? ''
  const mcpStatus = parseMcpStatus(raw['mcpStatus'])
  if (agentId === undefined || agentName === undefined || mcpStatus === undefined) return undefined
  const contextUsed = readOptionalNonNegSafeInt(raw['contextUsed'])
  const contextSize = readOptionalPosSafeInt(raw['contextSize'])
  const updatedAt = readOptionalFiniteNumber(raw['updatedAt']) ?? 0
  return {
    agentId,
    agentName,
    nodeId,
    cwd,
    mcpStatus,
    ...(contextUsed !== undefined ? { contextUsed } : {}),
    ...(contextSize !== undefined ? { contextSize } : {}),
    updatedAt,
  }
}

export function parseAcpTurnTrace(raw: unknown): AcpTurnTrace | undefined {
  if (!isPlainRecord(raw)) return undefined
  const turnId = readOptionalNonEmptyString(raw['turnId'])
  const taskId = readOptionalFiniteNumber(raw['taskId'])
  const attempt = readOptionalFiniteNumber(raw['attempt']) ?? 1
  const agentId = readOptionalNonEmptyString(raw['agentId'])
  const agentName = readOptionalNonEmptyString(raw['agentName']) ?? agentId
  const model = readOptionalNonEmptyString(raw['model'])
  const upstreamModelId = readOptionalNonEmptyString(raw['upstreamModelId']) ?? ''
  const nodeId = readOptionalNonEmptyString(raw['nodeId']) ?? 'local'
  const cwd = readOptionalNonEmptyString(raw['cwd']) ?? ''
  const statusRaw = raw['status']
  const mcpStatus = parseMcpStatus(raw['mcpStatus']) ?? 'unsupported'
  const assistantTimestamp = readOptionalFiniteNumber(raw['assistantTimestamp']) ?? 0
  const startedAt = readOptionalFiniteNumber(raw['startedAt']) ?? 0
  const updatedAt = readOptionalFiniteNumber(raw['updatedAt']) ?? startedAt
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
  const toolStepCount = Array.isArray(raw['toolSteps']) ? raw['toolSteps'].length : 0
  const thinkingLevel = readOptionalNonEmptyString(raw['thinkingLevel'])
  const usage = parseAcpUsage(raw['usage'])
  const contextUsed = readOptionalNonNegSafeInt(raw['contextUsed'])
  const contextSize = readOptionalPosSafeInt(raw['contextSize'])
  const lastError = readOptionalNonBlankRawString(raw['lastError'])
  const finishedAt = readOptionalFiniteNumber(raw['finishedAt'])

  return {
    turnId,
    taskId,
    attempt,
    agentId,
    agentName,
    model,
    upstreamModelId,
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    nodeId,
    cwd,
    status: statusRaw as AcpTurnStatus,
    toolStepCount,
    ...(usage !== undefined ? { usage } : {}),
    ...(contextUsed !== undefined ? { contextUsed } : {}),
    ...(contextSize !== undefined ? { contextSize } : {}),
    ...(lastError !== undefined ? { lastError } : {}),
    mcpStatus,
    assistantTimestamp,
    startedAt,
    updatedAt,
    ...(finishedAt !== undefined ? { finishedAt } : {}),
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
