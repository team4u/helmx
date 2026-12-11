/**
 * Pure data models and parsers for `builtin:acp` execution trajectory inspection.
 * Browser-safe: zero Node/server imports, zero runtime `@helmx/protocol` imports.
 */
import type { StatusLightTone } from '@helmx/ui'

export type AcpExecutionStatus =
  | 'running'
  | 'awaiting_ask'
  | 'idle'
  | 'completed'
  | 'failed'
  | 'aborted'

export interface AcpExecutionToolCall {
  toolCallId: string
  title?: string
  kind?: string
  status?: string
  startedAt?: number
  updatedAt?: number
  inputPreview?: string
  outputPreview?: string
}

export interface AcpExecutionUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  thoughtTokens?: number
  totalTokens: number
}

export interface AcpInspectDto {
  executionId: string
  agentId: string
  nodeId: string
  cwd: string
  model: string
  thinkingLevel?: string
  status: AcpExecutionStatus
  toolCalls: AcpExecutionToolCall[]
  thoughtSummary?: string
  outputPreview: string
  usage?: AcpExecutionUsage
  lastError?: string
  updatedAt: number
}

const VALID_EXECUTION_STATUSES = new Set<AcpExecutionStatus>([
  'running',
  'awaiting_ask',
  'idle',
  'completed',
  'failed',
  'aborted',
])

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function readOptionalNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed !== '' ? trimmed : undefined
}

export function readOptionalNonBlankRawString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

export function readOptionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * Claim only external executions owned by `builtin:acp`.
 * Requires a non-empty `executionId`, plus either `agentType` prefixed with `acp:`
 * or `executionId` prefixed with `acp_` when `agentType` is absent.
 */
export function isAcpExternalExecution(
  agentType: string | undefined,
  executionId: string | undefined,
): executionId is string {
  const execId = readOptionalNonEmptyString(executionId)
  if (execId === undefined) return false
  const agent = readOptionalNonEmptyString(agentType)
  if (agent !== undefined) return agent.startsWith('acp:')
  return execId.startsWith('acp_')
}

export function isActiveAcpStatus(status: string | undefined): boolean {
  return status === 'running' || status === 'awaiting_ask' || status === 'working' || status === 'blocked'
}

export function acpExecutionStatusTone(status: string | undefined): StatusLightTone {
  switch (status) {
    case 'running':
    case 'working':
      return 'working'
    case 'awaiting_ask':
    case 'blocked':
      return 'blocked'
    case 'completed':
    case 'done':
      return 'done'
    case 'failed':
    case 'error':
      return 'failed'
    case 'aborted':
      return 'aborted'
    case 'idle':
      return 'idle'
    default:
      return 'pending'
  }
}

export function acpToolCallStatusTone(status: string | undefined): StatusLightTone {
  const norm = status?.trim().toLowerCase() ?? ''
  if (norm === '' || norm === 'pending') return 'pending'
  if (norm === 'running' || norm === 'in_progress' || norm === 'working') return 'working'
  if (norm === 'failed' || norm === 'error' || norm === 'rejected' || norm === 'denied') return 'failed'
  if (norm === 'aborted' || norm === 'cancelled' || norm === 'canceled') return 'aborted'
  if (norm === 'completed' || norm === 'done' || norm === 'ok' || norm.startsWith('approved')) return 'done'
  return 'idle'
}

export function parseAcpToolCalls(raw: unknown): AcpExecutionToolCall[] {
  if (!Array.isArray(raw)) return []
  const out: AcpExecutionToolCall[] = []
  for (const item of raw) {
    if (!isPlainRecord(item)) continue
    const toolCallId = readOptionalNonEmptyString(item['toolCallId'])
    if (toolCallId === undefined) continue
    const title = readOptionalNonEmptyString(item['title'])
    const kind = readOptionalNonEmptyString(item['kind'])
    const status = readOptionalNonEmptyString(item['status'])
    const startedAt = readOptionalFiniteNumber(item['startedAt'])
    const updatedAt = readOptionalFiniteNumber(item['updatedAt'])
    const inputPreview = typeof item['inputPreview'] === 'string' && item['inputPreview'] !== ''
      ? item['inputPreview']
      : undefined
    const outputPreview = typeof item['outputPreview'] === 'string' && item['outputPreview'] !== ''
      ? item['outputPreview']
      : undefined
    out.push({
      toolCallId,
      ...(title !== undefined ? { title } : {}),
      ...(kind !== undefined ? { kind } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      ...(inputPreview !== undefined ? { inputPreview } : {}),
      ...(outputPreview !== undefined ? { outputPreview } : {}),
    })
  }
  return out
}

export function parseAcpUsage(raw: unknown): AcpExecutionUsage | undefined {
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

export function parseAcpInspectOutput(raw: unknown): AcpInspectDto | undefined {
  if (!isPlainRecord(raw)) return undefined
  const executionId = readOptionalNonEmptyString(raw['executionId'])
  const agentId = readOptionalNonEmptyString(raw['agentId'])
  const nodeId = readOptionalNonEmptyString(raw['nodeId'])
  const cwd = readOptionalNonEmptyString(raw['cwd'])
  const model = readOptionalNonEmptyString(raw['model'])
  const statusRaw = raw['status']
  const updatedAt = readOptionalFiniteNumber(raw['updatedAt'])
  if (
    executionId === undefined ||
    agentId === undefined ||
    nodeId === undefined ||
    cwd === undefined ||
    model === undefined ||
    typeof statusRaw !== 'string' ||
    !VALID_EXECUTION_STATUSES.has(statusRaw as AcpExecutionStatus) ||
    updatedAt === undefined
  ) {
    return undefined
  }
  const thinkingLevel = readOptionalNonEmptyString(raw['thinkingLevel'])
  const thoughtSummary = readOptionalNonBlankRawString(raw['thoughtSummary'])
  const outputPreview = typeof raw['outputPreview'] === 'string' ? raw['outputPreview'] : ''
  const usage = parseAcpUsage(raw['usage'])
  const lastError = readOptionalNonBlankRawString(raw['lastError'])

  return {
    executionId,
    agentId,
    nodeId,
    cwd,
    model,
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    status: statusRaw as AcpExecutionStatus,
    toolCalls: parseAcpToolCalls(raw['toolCalls']),
    ...(thoughtSummary !== undefined ? { thoughtSummary } : {}),
    outputPreview,
    ...(usage !== undefined ? { usage } : {}),
    ...(lastError !== undefined ? { lastError } : {}),
    updatedAt,
  }
}

export function formatAcpUsageText(usage: AcpExecutionUsage): string {
  const parts: string[] = [
    `in ${usage.inputTokens.toLocaleString()}`,
    `out ${usage.outputTokens.toLocaleString()}`,
  ]
  if (usage.cacheReadTokens !== undefined && usage.cacheReadTokens > 0) {
    parts.push(`cache ${usage.cacheReadTokens.toLocaleString()}`)
  }
  if (usage.thoughtTokens !== undefined && usage.thoughtTokens > 0) {
    parts.push(`thought ${usage.thoughtTokens.toLocaleString()}`)
  }
  parts.push(`total ${usage.totalTokens.toLocaleString()}`)
  return parts.join(' · ')
}
