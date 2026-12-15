/** Boundary validators for compute node IDs and spawn execution callbacks (`AgentExecutionInfo`, `AgentGateResult`). */
import { HelmxError } from './error.js'
import { sanitizeAgentNamespacedMeta } from './meta.js'
import type { AgentExecutionInfo, AgentGateResult } from './plugin-dto.js'
import { isAbsoluteTargetPath } from './target-path.js'

export const NODE_ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
export const NODE_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
export const isValidNodeId = (value: unknown): value is string => typeof value === 'string' && NODE_ID_REGEX.test(value)
export const isAbsoluteAgentPath = isAbsoluteTargetPath

const EXEC_KEYS = new Set(['nodeId', 'conversationId', 'executionId', 'effectiveCwd', 'meta'])
const GATE_KEYS = new Set(['ok', 'output', 'exitCode', 'timedOut'])

const execError = (agentId: string, reason: string) =>
  new HelmxError('execution_info_invalid', `onResolved callback from agent '${agentId}' is invalid: ${reason}`, 502, { agentId, reason })

export function sanitizeAgentExecutionInfo(value: unknown, context: { agentId: string }): AgentExecutionInfo {
  const source = value as Partial<AgentExecutionInfo> | null
  if (source === null || typeof source !== 'object' || Array.isArray(source)) {
    throw execError(context.agentId, 'callback payload must be an object')
  }
  for (const key of Object.keys(source)) {
    if (!EXEC_KEYS.has(key)) throw execError(context.agentId, `unknown field "${key}"`)
  }
  const out: AgentExecutionInfo = {}
  if (source.nodeId !== undefined) {
    if (typeof source.nodeId !== 'string' || source.nodeId.trim() === '') throw execError(context.agentId, 'nodeId must be a non-empty string')
    out.nodeId = source.nodeId
  }
  if (source.conversationId !== undefined) {
    if (typeof source.conversationId !== 'number' || !Number.isInteger(source.conversationId) || source.conversationId < 1) {
      throw execError(context.agentId, 'conversationId must be a positive integer')
    }
    out.conversationId = source.conversationId
  }
  if (source.executionId !== undefined) {
    if (typeof source.executionId !== 'string' || source.executionId.length === 0) throw execError(context.agentId, 'executionId must be a non-empty string')
    out.executionId = source.executionId
  }
  if (source.effectiveCwd !== undefined) {
    if (typeof source.effectiveCwd !== 'string' || !isAbsoluteAgentPath(source.effectiveCwd)) throw execError(context.agentId, 'effectiveCwd must be an absolute path')
    out.effectiveCwd = source.effectiveCwd
  }
  if (source.meta !== undefined) {
    out.meta = sanitizeAgentNamespacedMeta(source.meta, { agentId: context.agentId, field: 'onResolved meta' })
  }
  if (out.conversationId === undefined && out.executionId === undefined) {
    throw execError(context.agentId, 'at least one of conversationId or executionId must be reported')
  }
  return out
}

export function sanitizeAgentGateResult(value: unknown, context: { agentId: string }): AgentGateResult {
  const source = value as Partial<AgentGateResult> | null
  if (
    source === null || typeof source !== 'object' || Array.isArray(source) ||
    typeof source.ok !== 'boolean' || typeof source.output !== 'string' ||
    Object.keys(source).some((k) => !GATE_KEYS.has(k))
  ) {
    throw new HelmxError(
      'gate_result_invalid',
      `onGateResult callback from agent '${context.agentId}' must be { ok: boolean, output: string, exitCode?: number | null, timedOut?: boolean } and must not carry unknown fields`,
      502,
      { agentId: context.agentId },
    )
  }
  if (source.exitCode !== undefined && source.exitCode !== null && (typeof source.exitCode !== 'number' || !Number.isInteger(source.exitCode))) {
    throw new HelmxError(
      'gate_result_invalid',
      `onGateResult callback from agent '${context.agentId}' must have exitCode as an integer or null, received ${String(source.exitCode)}`,
      502,
      { agentId: context.agentId, field: 'exitCode' },
    )
  }
  if (source.timedOut !== undefined && typeof source.timedOut !== 'boolean') {
    throw new HelmxError(
      'gate_result_invalid',
      `onGateResult callback from agent '${context.agentId}' must have timedOut as a boolean`,
      502,
      { agentId: context.agentId, field: 'timedOut' },
    )
  }
  return {
    ok: source.ok,
    output: source.output,
    ...(source.exitCode !== undefined ? { exitCode: source.exitCode } : {}),
    ...(source.timedOut !== undefined ? { timedOut: source.timedOut } : {}),
  }
}

export function agentGateResultMissingError(context: { agentId: string; executionId?: string; command: string }): HelmxError {
  return new HelmxError(
    'gate_result_missing',
    `external execution environment (executionId='${context.executionId ?? 'unknown'}') did not report the gate result` +
      ` (agent '${context.agentId}', gate command: ${context.command.slice(0, 200)}); ` +
      'refusing to guess the remote working directory and re-run the gate locally — fix the external runtime to report onGateResult',
    502,
    { agentId: context.agentId, ...(context.executionId !== undefined ? { executionId: context.executionId } : {}), command: context.command },
  )
}
