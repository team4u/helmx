/**
 * Pure contracts, constants, JSON schemas, and validation helpers for `builtin:acp`.
 */
import {
  DEFAULT_NODE_ID,
  HelmxError,
  SCHEMA_PRIMITIVES,
  isAbsoluteTargetPath,
  isValidNodeId,
  parseModelTierRef,
  s,
  type Infer,
} from '@helmx/protocol'

export const ACP_PLUGIN_ID = 'builtin:acp' as const
export const ACP_PROVIDER_ID = 'acp' as const
export const ACP_DEFAULT_MODEL_SEGMENT = 'default' as const
export const ACP_SCREEN_ID = 'acp' as const
export const ACP_SKILL_ID = 'acp' as const
export const ACP_AGENTS_DOC = 'agents' as const
export const ACP_STATUS_DOC = 'status' as const
export const ACP_WORKSPACE_HANDOFF_SECTION_ID = 'acp.workspace_handoff' as const
export const ACP_CLIENT_NAME = 'helmx' as const
export const ACP_CLIENT_VERSION = '0.1.0' as const

export const ACP_APPROVAL_MODES = ['auto', 'ask'] as const
export type AcpApprovalMode = (typeof ACP_APPROVAL_MODES)[number]

export const ACP_EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type AcpEffortLevel = (typeof ACP_EFFORT_ORDER)[number]

export const ACP_AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/
export const ACP_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/

export const ACP_DEFAULT_IDLE_TIMEOUT_SEC = 600
export const ACP_MIN_IDLE_TIMEOUT_SEC = 30
export const ACP_MAX_IDLE_TIMEOUT_SEC = 7200

export const ACP_DEFAULT_MAX_CONCURRENT_SESSIONS = 4
export const ACP_MIN_MAX_CONCURRENT_SESSIONS = 1
export const ACP_MAX_MAX_CONCURRENT_SESSIONS = 16

export const ACP_MAX_AGENTS = 64
export const ACP_JSONRPC_MAX_LINE_BYTES = 16 * 1024 * 1024
/**
 * Default per-turn inactivity watchdog in ms (`0` = disabled by default).
 * External ACP agents legitimately run long internal subagents/builds without emitting periodic
 * `session/update` heartbeats; real liveness failures are caught deterministically by process exit
 * (`0x06 exit`), `/ws/node-pipe` RFC 6455 ping/pong keepalive, or explicit `abort`.
 */
export const ACP_INACTIVITY_TIMEOUT_MS = 0
export const ACP_CANCEL_DRAIN_MS = 1_500
export const ACP_PIPE_OPEN_TIMEOUT_MS = 30_000
export const ACP_PROBE_TIMEOUT_MS = 30_000
export const ACP_IDLE_SWEEP_INTERVAL_MS = 60_000
/** Default FIFO capacity waiter timeout in ms (`0` = wait until slot releases, agent stops, or signal aborts). */
export const ACP_CAPACITY_WAIT_TIMEOUT_MS = 0

// ---------------------------------------------------------------------------
// JSON Schemas & Single-Source Inferred Domain Types for 5 public ctx.actions
// ---------------------------------------------------------------------------

export const ACP_MODEL_OPTION_SCHEMA = s.object({
  /** Raw modelId reported by the upstream ACP agent. */
  id: SCHEMA_PRIMITIVES.nonEmptyString,
  displayName: s.optional(s.string()),
  /** Upstream configOption ID & supported values for thinking/reasoning level (populated by probe). */
  thinkingOptionId: s.optional(s.string()),
  supportedThinkingValues: s.optional(s.array(s.string())),
  /** Effort-level to concrete upstream modelId mapping for aggregated effort-suffixed model families. */
  effortModelIds: s.optional(s.record(s.string())),
  /** Default effort level reported by upstream or aggregated effort-suffixed model family. */
  defaultEffort: s.optional(s.string()),
  /** Recorded only when upstream explicitly reports a positive integer context window. */
  contextWindow: s.optional(s.integer({ minimum: 1 })),
})

export const ACP_PROBE_SNAPSHOT_SCHEMA = s.object({
  at: s.number(),
  nodeId: SCHEMA_PRIMITIVES.nonEmptyString,
  ok: s.boolean(),
  agentVersion: s.optional(s.string()),
  resumable: s.optional(s.boolean()),
  loadable: s.optional(s.boolean()),
  supportsImages: s.optional(s.boolean()),
  supportsMcpHttp: s.optional(s.boolean()),
  availableModels: s.optional(s.array(ACP_MODEL_OPTION_SCHEMA)),
  error: s.optional(s.string()),
})

const ACP_AGENT_CONFIG_SCHEMA = s.object({
  /** Agent ID matching `^[a-z0-9][a-z0-9_-]{0,31}$` (models addressed as `acp/<id>/<modelId>`). */
  id: SCHEMA_PRIMITIVES.nonEmptyString,
  name: SCHEMA_PRIMITIVES.nonEmptyString,
  enabled: s.boolean(),
  /** Default compute node ID (defaults to `'local'`; explicit `request.nodeId` takes precedence). */
  defaultNodeId: SCHEMA_PRIMITIVES.nonEmptyString,
  /** Optional default working directory on `defaultNodeId` (absolute path; applies only when resolved node === `defaultNodeId`). */
  defaultCwd: s.optional(s.string()),
  /** Executable filename or absolute path. */
  command: SCHEMA_PRIMITIVES.nonEmptyString,
  /** CLI arguments (defaults to `[]`). */
  args: s.array(s.string()),
  /** Non-sensitive environment variables. */
  env: s.record(s.string()),
  /** Sensitive env var names whose values live strictly in `ctx.host.secrets` (`env:<agentId>:<VAR>`). */
  secretEnvKeys: s.array(s.string()),
  /** Tool permission mode: `'auto'` auto-approves regular tool permissions / `'ask'` forwards to AskDoc. */
  approvalMode: s.enum(ACP_APPROVAL_MODES),
  /** Warm idle process keep-alive in seconds (30..7200, default 600). */
  idleTimeoutSec: s.integer({ minimum: ACP_MIN_IDLE_TIMEOUT_SEC, maximum: ACP_MAX_IDLE_TIMEOUT_SEC }),
  /** Max concurrent live processes per agent (1..16, default 4). */
  maxConcurrentSessions: s.integer({
    minimum: ACP_MIN_MAX_CONCURRENT_SESSIONS,
    maximum: ACP_MAX_MAX_CONCURRENT_SESSIONS,
  }),
  /** Explicitly selected open model whitelist (defaults to `[]`). */
  selectedModels: s.array(ACP_MODEL_OPTION_SCHEMA),
  /** Default model ID (falls back to `selectedModels[0]?.id`). */
  defaultModelId: s.optional(s.string()),
  /** Default thinking level (omitted when unspecified). */
  defaultThinkingLevel: s.optional(s.string()),
  /** Last probe snapshot (UI aid only; never auto-enables models). */
  lastProbe: s.optional(ACP_PROBE_SNAPSHOT_SCHEMA),
})

export const ACP_AGENT_SUMMARY_SCHEMA = s.extend(ACP_AGENT_CONFIG_SCHEMA, {
  activeExecutions: s.integer({ minimum: 0 }),
  warmIdleProcesses: s.integer({ minimum: 0 }),
})

export const ACP_LIST_OUTPUT_SCHEMA = s.object({
  agents: s.array(ACP_AGENT_SUMMARY_SCHEMA),
  activeExecutions: s.integer({ minimum: 0 }),
  warmIdleProcesses: s.integer({ minimum: 0 }),
})

export const ACP_PROBE_INPUT_SCHEMA = s.object({
  id: s.optional(s.string({ minLength: 1, description: 'Existing agent ID to probe (merges stored config and secrets)' })),
  nodeId: s.optional(s.string({ minLength: 1, description: 'Target compute node ID (defaults to agent defaultNodeId or local)' })),
  cwd: s.optional(s.string({ description: 'Optional working directory on the target node (absolute path; falls back to agent defaultCwd on matching node)' })),
  command: s.optional(s.string({ minLength: 1, description: 'CLI executable name or path' })),
  args: s.optional(s.array(s.string(), { description: 'CLI arguments' })),
  env: s.optional(s.record(s.string(), { description: 'Non-sensitive environment variables' })),
  secretEnv: s.optional(
    s.record(s.string(), {
      description: 'Sensitive environment variables for probing (forbidden from conversation context)',
    }),
  ),
})

export const ACP_PROBE_OUTPUT_SCHEMA = s.object({
  ok: s.boolean(),
  nodeId: SCHEMA_PRIMITIVES.nonEmptyString,
  agentVersion: s.optional(s.string()),
  resumable: s.boolean(),
  loadable: s.boolean(),
  supportsImages: s.boolean(),
  supportsMcpHttp: s.optional(s.boolean()),
  availableModels: s.array(ACP_MODEL_OPTION_SCHEMA),
  diagnostics: s.array(s.string()),
})

export const ACP_SAVE_INPUT_SCHEMA = s.object({
  id: s.string({ minLength: 1, maxLength: 32, description: 'Agent ID (lowercase alphanumeric, hyphen, underscore)' }),
  name: s.string({ minLength: 1, maxLength: 120, description: 'Human-readable agent display name' }),
  enabled: s.optional(s.boolean({ description: 'Whether the agent is enabled for dispatch (defaults to true)' })),
  defaultNodeId: s.optional(s.string({ minLength: 1, description: 'Default compute node ID (defaults to local)' })),
  defaultCwd: s.optional(
    s.string({
      description: 'Optional default working directory on defaultNodeId (absolute path; empty string clears)',
    }),
  ),
  command: s.string({ minLength: 1, description: 'Executable name or absolute path' }),
  args: s.optional(s.array(s.string(), { description: 'CLI arguments (defaults to empty array when omitted)' })),
  env: s.optional(s.record(s.string(), { description: 'Non-sensitive environment variables' })),
  secretEnv: s.optional(
    s.record(s.nullable(s.string()), {
      description: 'Write-only sensitive env map (string sets/updates, null deletes; forbidden from conversation context)',
    }),
  ),
  approvalMode: s.optional(s.enum(ACP_APPROVAL_MODES, { description: 'Tool approval mode (auto | ask, default auto)' })),
  idleTimeoutSec: s.optional(
    s.integer({
      minimum: ACP_MIN_IDLE_TIMEOUT_SEC,
      maximum: ACP_MAX_IDLE_TIMEOUT_SEC,
      description: 'Warm idle process timeout in seconds (30..7200, default 600)',
    }),
  ),
  maxConcurrentSessions: s.optional(
    s.integer({
      minimum: ACP_MIN_MAX_CONCURRENT_SESSIONS,
      maximum: ACP_MAX_MAX_CONCURRENT_SESSIONS,
      description: 'Max concurrent live sessions per agent (1..16, default 4)',
    }),
  ),
  selectedModels: s.array(ACP_MODEL_OPTION_SCHEMA, {
    description: 'Explicitly whitelisted models open for dispatch',
  }),
  defaultModelId: s.optional(s.string({ description: 'Default model ID (must be in selectedModels when non-empty)' })),
  defaultThinkingLevel: s.optional(s.string({ description: 'Default thinking level for the default model' })),
})

export const ACP_SAVE_OUTPUT_SCHEMA = s.object({
  agent: ACP_AGENT_SUMMARY_SCHEMA,
  parkedProcesses: s.integer({ minimum: 0 }),
})

export const ACP_REMOVE_INPUT_SCHEMA = s.object({
  id: s.string({ minLength: 1, description: 'Configured ACP agent ID to remove' }),
})

export const ACP_REMOVE_OUTPUT_SCHEMA = s.object({
  removed: s.literal(true),
  id: SCHEMA_PRIMITIVES.nonEmptyString,
  parkedProcesses: s.integer({ minimum: 0 }),
})

export const ACP_PARK_INPUT_SCHEMA = s.object({
  agentId: s.optional(s.string({ minLength: 1, description: 'Optional agent ID filter' })),
  nodeId: s.optional(s.string({ minLength: 1, description: 'Optional compute node ID filter' })),
})

export const ACP_PARK_OUTPUT_SCHEMA = s.object({
  parkedProcesses: s.integer({ minimum: 0 }),
  busySkipped: s.integer({ minimum: 0 }),
})

export type AcpModelOption = Infer<typeof ACP_MODEL_OPTION_SCHEMA>
export type AcpProbeSnapshot = Infer<typeof ACP_PROBE_SNAPSHOT_SCHEMA>
export type AcpAgentConfig = Infer<typeof ACP_AGENT_CONFIG_SCHEMA>
export type AcpAgentSummary = Infer<typeof ACP_AGENT_SUMMARY_SCHEMA>
export type AcpProbeResult = Infer<typeof ACP_PROBE_OUTPUT_SCHEMA>
export type AcpListOutput = Infer<typeof ACP_LIST_OUTPUT_SCHEMA>
export type AcpProbeInput = Infer<typeof ACP_PROBE_INPUT_SCHEMA>
export type AcpProbeOutput = AcpProbeResult
export type AcpSaveInput = Infer<typeof ACP_SAVE_INPUT_SCHEMA>
export type AcpSaveOutput = Infer<typeof ACP_SAVE_OUTPUT_SCHEMA>
export type AcpRemoveInput = Infer<typeof ACP_REMOVE_INPUT_SCHEMA>
export type AcpRemoveOutput = Infer<typeof ACP_REMOVE_OUTPUT_SCHEMA>
export type AcpParkInput = Infer<typeof ACP_PARK_INPUT_SCHEMA>
export type AcpParkOutput = Infer<typeof ACP_PARK_OUTPUT_SCHEMA>

export interface AcpAgentsDoc {
  version: 1
  agents: AcpAgentConfig[]
}

export interface AcpAgentStatusCounts {
  active: number
  idle: number
}

export interface AcpStatusDoc {
  byAgent: Record<string, AcpAgentStatusCounts>
}

export interface AcpUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  thoughtTokens?: number
  totalTokens: number
}

/**
 * Rolling upstream ACP session context occupancy (`sessionUpdate === 'usage_update'`).
 * Kept strictly separate from per-turn billable `AcpUsage`.
 */
export interface AcpContextOccupancy {
  readonly used: number
  readonly size?: number
}
export interface AcpToolCallRecord {
  toolCallId: string
  title?: string
  kind?: string
  status?: string
  startedAt?: number
  updatedAt?: number
  inputPreview?: string
  outputPreview?: string
}

// ---------------------------------------------------------------------------
// Helpers & Validators
// ---------------------------------------------------------------------------

export function secretEnvKey(agentId: string, varName: string): string {
  return `env:${agentId}:${varName}`
}

export function assertValidAgentId(id: string): string {
  const trimmed = id.trim()
  if (!ACP_AGENT_ID_PATTERN.test(trimmed)) {
    throw new HelmxError(
      'validation_error',
      `Invalid ACP agent id '${id}': must match ${ACP_AGENT_ID_PATTERN.source}`,
      400,
      { id },
    )
  }
  return trimmed
}

export function assertValidNodeIdOrDefault(nodeId: string | undefined): string {
  const effective = nodeId === undefined || nodeId.trim() === '' ? DEFAULT_NODE_ID : nodeId.trim()
  if (!isValidNodeId(effective)) {
    throw new HelmxError(
      'validation_error',
      `Invalid compute nodeId '${effective}'`,
      400,
      { nodeId: effective },
    )
  }
  return effective
}

export function assertValidOptionalCwd(raw: string | undefined, fieldName = 'defaultCwd'): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  if (!isAbsoluteTargetPath(trimmed)) {
    throw new HelmxError(
      'validation_error',
      `${fieldName} must be an absolute path (starting with / on POSIX, drive letter C:\\ or UNC \\\\server\\share on Windows): received '${trimmed}'`,
      400,
      { field: fieldName, cwd: trimmed },
    )
  }
  return trimmed
}

/**
 * Single authoritative target pre-resolution for ACP agent spawns:
 * - `nodeId`: explicit `request.nodeId` > `agent.defaultNodeId`;
 * - `cwd`: explicit `request.cwd` > `agent.defaultCwd` (eligible only when resolved `nodeId === agent.defaultNodeId`).
 */
export function resolveAcpRequestedTarget(
  agent: Pick<AcpAgentConfig, 'defaultNodeId' | 'defaultCwd'>,
  request: { nodeId?: string; cwd?: string },
): { nodeId: string; cwd?: string } {
  const nodeId = request.nodeId ?? agent.defaultNodeId
  const cwd =
    request.cwd !== undefined
      ? request.cwd
      : nodeId === agent.defaultNodeId
        ? agent.defaultCwd
        : undefined
  return cwd !== undefined ? { nodeId, cwd } : { nodeId }
}

export function assertValidEnvRecord(
  record: Record<string, string> | undefined,
  fieldName: string,
): Record<string, string> {
  if (record === undefined) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(record)) {
    if (!ACP_ENV_KEY_PATTERN.test(k)) {
      throw new HelmxError(
        'validation_error',
        `Invalid environment variable name '${k}' in ${fieldName}`,
        400,
        { field: fieldName, key: k },
      )
    }
    if (typeof v !== 'string') {
      throw new HelmxError(
        'validation_error',
        `Environment variable '${k}' in ${fieldName} must be a string`,
        400,
        { field: fieldName, key: k },
      )
    }
    out[k] = v
  }
  return out
}

export function assertNoSecretEnvFromConversation(
  conversationId: number | undefined,
  secretEnv: Record<string, string | null> | undefined,
): void {
  if (conversationId === undefined || secretEnv === undefined) return
  for (const [key, value] of Object.entries(secretEnv)) {
    if (typeof value === 'string' && value.length > 0) {
      throw new HelmxError(
        'acp_secret_context_forbidden',
        `Refusing to accept plaintext secretEnv ('${key}') from conversation context; configure secret variables via the Web UI or terminal CLI (helmx acp save) instead`,
        403,
        { key, conversationId },
      )
    }
  }
}

const INLINE_MODEL_EFFORT_RE = /^(.+)-(minimal|low|medium|high|xhigh|max)$/i

export function extractInlineModelEffort(
  modelId: string,
): { baseId: string; effort: string } | undefined {
  const trimmed = modelId.trim()
  if (trimmed === '') return undefined
  const match = INLINE_MODEL_EFFORT_RE.exec(trimmed)
  if (!match) return undefined
  const baseId = match[1]!.trim()
  if (baseId === '') return undefined
  return {
    baseId,
    effort: match[2]!.toLowerCase(),
  }
}

export function effortOrderIndex(effort: string): number {
  return (ACP_EFFORT_ORDER as readonly string[]).indexOf(effort.trim().toLowerCase())
}

/**
 * Pick the closest effort value in `supported` to `requested` according to `ACP_EFFORT_ORDER`,
 * breaking ties toward higher effort. Preserves the original string casing from `supported`.
 */
export function closestEffort(
  requested: string,
  supported: readonly string[],
): string | undefined {
  const reqNorm = requested.trim().toLowerCase()
  if (reqNorm === '' || supported.length === 0) return undefined

  for (const candidate of supported) {
    if (candidate.trim().toLowerCase() === reqNorm) {
      return candidate
    }
  }

  const targetIdx = effortOrderIndex(reqNorm)
  if (targetIdx === -1) return undefined

  let best: string | undefined
  let bestIdx = -1
  let bestDistance = Number.POSITIVE_INFINITY

  for (const candidate of supported) {
    const idx = effortOrderIndex(candidate)
    if (idx === -1) continue
    const distance = Math.abs(idx - targetIdx)
    if (distance < bestDistance || (distance === bestDistance && idx > bestIdx)) {
      best = candidate
      bestIdx = idx
      bestDistance = distance
    }
  }

  return best
}

export function hasEffortModelIds(model: Pick<AcpModelOption, 'effortModelIds'>): boolean {
  if (!model.effortModelIds || typeof model.effortModelIds !== 'object') return false
  return Object.entries(model.effortModelIds).some(
    ([k, v]) => k.trim() !== '' && typeof v === 'string' && v.trim() !== '',
  )
}

export function isLockedInlineEffortModel(
  model: Pick<AcpModelOption, 'id' | 'effortModelIds'>,
): boolean {
  return extractInlineModelEffort(model.id) !== undefined && !hasEffortModelIds(model)
}

export function sanitizeModelOptions(models: readonly AcpModelOption[]): AcpModelOption[] {
  const seen = new Set<string>()
  const out: AcpModelOption[] = []
  for (const m of models) {
    const id = m.id.trim()
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    const option: AcpModelOption = { id }
    if (typeof m.displayName === 'string' && m.displayName.trim() !== '') {
      option.displayName = m.displayName.trim()
    }
    if (typeof m.effortModelIds === 'object' && m.effortModelIds !== null && !Array.isArray(m.effortModelIds)) {
      const sanitizedMap: Record<string, string> = {}
      for (const [k, v] of Object.entries(m.effortModelIds)) {
        const key = k.trim().toLowerCase()
        const val = typeof v === 'string' ? v.trim() : ''
        if (key !== '' && val !== '') {
          sanitizedMap[key] = val
        }
      }
      if (Object.keys(sanitizedMap).length > 0) {
        option.effortModelIds = sanitizedMap
      }
    }
    const lockedInline = isLockedInlineEffortModel(option)
    if (!lockedInline) {
      if (typeof m.thinkingOptionId === 'string' && m.thinkingOptionId.trim() !== '') {
        option.thinkingOptionId = m.thinkingOptionId.trim()
      }
      if (Array.isArray(m.supportedThinkingValues)) {
        const vals = [...new Set(m.supportedThinkingValues.map((v) => v.trim()).filter((v) => v.length > 0))]
        if (vals.length > 0) option.supportedThinkingValues = vals
      }
      if (typeof m.defaultEffort === 'string' && m.defaultEffort.trim() !== '') {
        const normalizedDefault = m.defaultEffort.trim().toLowerCase()
        const validEffortValues =
          option.supportedThinkingValues !== undefined
            ? option.supportedThinkingValues
            : option.effortModelIds !== undefined
              ? Object.keys(option.effortModelIds)
              : undefined
        if (
          validEffortValues !== undefined &&
          validEffortValues.some((v) => v.toLowerCase() === normalizedDefault)
        ) {
          option.defaultEffort = normalizedDefault
        }
      }
    }
    if (typeof m.contextWindow === 'number' && Number.isSafeInteger(m.contextWindow) && m.contextWindow > 0) {
      option.contextWindow = m.contextWindow
    }
    out.push(option)
  }
  return out
}

export function parseAcpModelId(modelId: string): { agentId: string; upstreamModelId: string } | undefined {
  const slash = modelId.indexOf('/')
  if (slash <= 0 || slash >= modelId.length - 1) return undefined
  const agentId = modelId.slice(0, slash).trim()
  const upstreamModelId = modelId.slice(slash + 1).trim()
  if (agentId === '' || upstreamModelId === '' || !ACP_AGENT_ID_PATTERN.test(agentId)) return undefined
  return { agentId, upstreamModelId }
}

export function parseAcpCanonicalModelRef(
  canonicalRef: string,
): { agentId: string; upstreamModelId: string } | undefined {
  const prefix = `${ACP_PROVIDER_ID}/`
  if (!canonicalRef.startsWith(prefix)) return undefined
  return parseAcpModelId(canonicalRef.slice(prefix.length))
}

/**
 * Whether an enabled agent with an empty `selectedModels` whitelist is allowed to expose
 * the synthetic `acp/<agentId>/default` model (true when the CLI has no probed static model list;
 * false when `lastProbe` discovered concrete models and the user deliberately unchecked all of them).
 */
export function isAgentDefaultModelAllowed(agent: AcpAgentConfig): boolean {
  if (agent.selectedModels.length > 0) return false
  const probed = agent.lastProbe?.availableModels
  return probed === undefined || probed.length === 0
}

export function resolveAgentModelAndThinking(
  agent: AcpAgentConfig,
  requestedModel: string | undefined,
  requestedEffort: string | undefined,
): { modelOption: AcpModelOption; thinkingLevel?: string; isSyntheticDefault: boolean } {
  const rawEffort = requestedEffort !== undefined && requestedEffort.trim() !== ''
    ? requestedEffort.trim()
    : (agent.defaultThinkingLevel !== undefined && agent.defaultThinkingLevel.trim() !== ''
        ? agent.defaultThinkingLevel.trim()
        : undefined)

  if (agent.selectedModels.length === 0) {
    if (!isAgentDefaultModelAllowed(agent)) {
      throw new HelmxError(
        'acp_agent_no_models_configured',
        `ACP agent '${agent.id}' has no models selected in its whitelist; probe and select allowed models before dispatching`,
        400,
        { agentId: agent.id },
      )
    }
    const trimmedReq = requestedModel?.trim() ?? ''
    if (trimmedReq !== '' && trimmedReq !== ACP_DEFAULT_MODEL_SEGMENT) {
      throw new HelmxError(
        'acp_model_not_allowed',
        `Model '${trimmedReq}' is not allowed for ACP agent '${agent.id}' (only '${ACP_DEFAULT_MODEL_SEGMENT}' is available when no static model list is configured)`,
        400,
        { agentId: agent.id, requestedModel: trimmedReq, allowedModels: [ACP_DEFAULT_MODEL_SEGMENT] },
      )
    }
    const syntheticOption: AcpModelOption = {
      id: ACP_DEFAULT_MODEL_SEGMENT,
      displayName: `${agent.name} (Default)`,
    }
    if (rawEffort === undefined || rawEffort.toLowerCase() === 'off' || rawEffort.toLowerCase() === 'none') {
      return { modelOption: syntheticOption, isSyntheticDefault: true }
    }
    return { modelOption: syntheticOption, thinkingLevel: rawEffort, isSyntheticDefault: true }
  }

  const rawModel = requestedModel !== undefined && requestedModel.trim() !== ''
    ? requestedModel.trim()
    : (agent.defaultModelId && agent.defaultModelId.trim() !== ''
        ? agent.defaultModelId.trim()
        : agent.selectedModels[0]!.id)

  if (parseModelTierRef(rawModel) !== undefined) {
    const allowed = agent.selectedModels.map((m) => m.id).join(', ')
    throw new HelmxError(
      'acp_model_not_allowed',
      `ACP agent '${agent.id}' does not accept unresolved model tier '${rawModel}'; resolve to a concrete acp/${agent.id}/<modelId> reference (${allowed})`,
      400,
      { agentId: agent.id, requestedModel: rawModel, allowedModels: agent.selectedModels.map((m) => m.id) },
    )
  }

  const modelOption = agent.selectedModels.find((m) => m.id === rawModel)
  if (modelOption === undefined) {
    const allowed = agent.selectedModels.map((m) => m.id).join(', ')
    throw new HelmxError(
      'acp_model_not_allowed',
      `Model '${rawModel}' is not in ACP agent '${agent.id}' selected whitelist (allowed: ${allowed})`,
      400,
      { agentId: agent.id, requestedModel: rawModel, allowedModels: agent.selectedModels.map((m) => m.id) },
    )
  }

  if (isLockedInlineEffortModel(modelOption)) {
    return { modelOption, isSyntheticDefault: false }
  }

  if (rawEffort === undefined || rawEffort.toLowerCase() === 'off' || rawEffort.toLowerCase() === 'none') {
    return { modelOption, isSyntheticDefault: false }
  }

  const supported =
    modelOption.supportedThinkingValues !== undefined && modelOption.supportedThinkingValues.length > 0
      ? modelOption.supportedThinkingValues
      : hasEffortModelIds(modelOption)
        ? Object.keys(modelOption.effortModelIds!)
        : undefined
  if (supported === undefined || supported.length === 0) {
    if (requestedEffort !== undefined && requestedEffort.trim() !== '') {
      throw new HelmxError(
        'validation_error',
        `Model '${modelOption.id}' on ACP agent '${agent.id}' does not expose configurable thinking levels (received effort '${rawEffort}')`,
        400,
        { agentId: agent.id, model: modelOption.id, effort: rawEffort },
      )
    }
    return { modelOption, isSyntheticDefault: false }
  }

  const explicitEffortRequested = requestedEffort !== undefined && requestedEffort.trim() !== ''
  const matched =
    supported.find((v) => v === rawEffort) ??
    supported.find((v) => v.toLowerCase() === rawEffort.toLowerCase()) ??
    (hasEffortModelIds(modelOption) || !explicitEffortRequested
      ? closestEffort(rawEffort, supported)
      : undefined)
  if (matched === undefined) {
    if (!explicitEffortRequested) {
      return { modelOption, isSyntheticDefault: false }
    }
    throw new HelmxError(
      'validation_error',
      `Unsupported thinking level '${rawEffort}' for model '${modelOption.id}' on ACP agent '${agent.id}' (supported: ${supported.join(', ')})`,
      400,
      { agentId: agent.id, model: modelOption.id, effort: rawEffort, supportedThinkingValues: supported },
    )
  }

  return { modelOption, thinkingLevel: matched, isSyntheticDefault: false }
}

export function sanitizeAgentsDoc(raw: unknown): AcpAgentsDoc {
  if (typeof raw !== 'object' || raw === null || !Array.isArray((raw as { agents?: unknown }).agents)) {
    return { version: 1, agents: [] }
  }
  const seen = new Set<string>()
  const agents: AcpAgentConfig[] = []
  for (const item of (raw as { agents: unknown[] }).agents) {
    if (typeof item !== 'object' || item === null) continue
    const rec = item as Record<string, unknown>
    const id = typeof rec['id'] === 'string' ? rec['id'].trim() : ''
    if (!ACP_AGENT_ID_PATTERN.test(id) || seen.has(id)) continue
    seen.add(id)
    const name = typeof rec['name'] === 'string' && rec['name'].trim() !== '' ? rec['name'].trim() : id
    const defaultNodeId =
      typeof rec['defaultNodeId'] === 'string' && isValidNodeId(rec['defaultNodeId'].trim())
        ? rec['defaultNodeId'].trim()
        : DEFAULT_NODE_ID
    const rawDefaultCwd = typeof rec['defaultCwd'] === 'string' ? rec['defaultCwd'].trim() : ''
    const defaultCwd = rawDefaultCwd !== '' && isAbsoluteTargetPath(rawDefaultCwd) ? rawDefaultCwd : undefined
    const command = typeof rec['command'] === 'string' ? rec['command'].trim() : ''
    if (command === '') continue
    const args = Array.isArray(rec['args'])
      ? rec['args'].filter((a): a is string => typeof a === 'string')
      : []
    const env: Record<string, string> = {}
    if (typeof rec['env'] === 'object' && rec['env'] !== null && !Array.isArray(rec['env'])) {
      for (const [k, v] of Object.entries(rec['env'] as Record<string, unknown>)) {
        if (ACP_ENV_KEY_PATTERN.test(k) && typeof v === 'string') env[k] = v
      }
    }
    const secretEnvKeys = Array.isArray(rec['secretEnvKeys'])
      ? [...new Set(rec['secretEnvKeys'].filter((k): k is string => typeof k === 'string' && ACP_ENV_KEY_PATTERN.test(k)))].sort()
      : []
    const approvalMode: AcpApprovalMode = rec['approvalMode'] === 'ask' ? 'ask' : 'auto'
    const idleTimeoutSec =
      typeof rec['idleTimeoutSec'] === 'number' && Number.isSafeInteger(rec['idleTimeoutSec'])
        ? Math.min(ACP_MAX_IDLE_TIMEOUT_SEC, Math.max(ACP_MIN_IDLE_TIMEOUT_SEC, rec['idleTimeoutSec']))
        : ACP_DEFAULT_IDLE_TIMEOUT_SEC
    const maxConcurrentSessions =
      typeof rec['maxConcurrentSessions'] === 'number' && Number.isSafeInteger(rec['maxConcurrentSessions'])
        ? Math.min(ACP_MAX_MAX_CONCURRENT_SESSIONS, Math.max(ACP_MIN_MAX_CONCURRENT_SESSIONS, rec['maxConcurrentSessions']))
        : ACP_DEFAULT_MAX_CONCURRENT_SESSIONS
    const selectedModels = Array.isArray(rec['selectedModels'])
      ? sanitizeModelOptions(
          rec['selectedModels'].filter(
            (m): m is AcpModelOption =>
              typeof m === 'object' && m !== null && typeof (m as { id?: unknown }).id === 'string',
          ),
        )
      : []
    const defaultModelId =
      typeof rec['defaultModelId'] === 'string' && selectedModels.some((m) => m.id === rec['defaultModelId'])
        ? rec['defaultModelId']
        : undefined
    const defaultThinkingLevel =
      typeof rec['defaultThinkingLevel'] === 'string' && rec['defaultThinkingLevel'].trim() !== ''
        ? rec['defaultThinkingLevel'].trim()
        : undefined
    const lastProbe = sanitizeProbeSnapshot(rec['lastProbe'])
    agents.push({
      id,
      name,
      enabled: rec['enabled'] === true,
      defaultNodeId,
      ...(defaultCwd !== undefined ? { defaultCwd } : {}),
      command,
      args,
      env,
      secretEnvKeys,
      approvalMode,
      idleTimeoutSec,
      maxConcurrentSessions,
      selectedModels,
      ...(defaultModelId !== undefined ? { defaultModelId } : {}),
      ...(defaultThinkingLevel !== undefined ? { defaultThinkingLevel } : {}),
      ...(lastProbe !== undefined ? { lastProbe } : {}),
    })
  }
  agents.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return { version: 1, agents }
}

function sanitizeProbeSnapshot(raw: unknown): AcpProbeSnapshot | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  if (typeof rec['at'] !== 'number' || typeof rec['nodeId'] !== 'string' || typeof rec['ok'] !== 'boolean') {
    return undefined
  }
  const availableModels = Array.isArray(rec['availableModels'])
    ? sanitizeModelOptions(
        rec['availableModels'].filter(
          (m): m is AcpModelOption =>
            typeof m === 'object' && m !== null && typeof (m as { id?: unknown }).id === 'string',
        ),
      )
    : undefined
  return {
    at: rec['at'],
    nodeId: rec['nodeId'],
    ok: rec['ok'],
    ...(typeof rec['agentVersion'] === 'string' ? { agentVersion: rec['agentVersion'] } : {}),
    ...(typeof rec['resumable'] === 'boolean' ? { resumable: rec['resumable'] } : {}),
    ...(typeof rec['loadable'] === 'boolean' ? { loadable: rec['loadable'] } : {}),
    ...(typeof rec['supportsImages'] === 'boolean' ? { supportsImages: rec['supportsImages'] } : {}),
    ...(typeof rec['supportsMcpHttp'] === 'boolean' ? { supportsMcpHttp: rec['supportsMcpHttp'] } : {}),
    ...(availableModels !== undefined ? { availableModels } : {}),
    ...(typeof rec['error'] === 'string' ? { error: rec['error'] } : {}),
  }
}
