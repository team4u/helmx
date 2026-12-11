/**
 * Browser-safe sessionDoc & runtime status types shared between `builtin:acp` server (`provider.ts`, `pool.ts`)
 * and `builtin:acp` client UI (`client/**`).
 *
 * Strictly zero Node imports and zero runtime `@helmx/protocol` imports so plugin client bundles stay lightweight.
 */

export const ACP_SESSION_DOC = 'acp_session' as const
export const ACP_TURNS_DOC = 'acp_turns' as const
export const ACP_RUNTIME_DOC = 'acp_runtime' as const
export const ACP_TURNS_MAX_ARCHIVED = 50

export type AcpMcpStatus = 'mounted' | 'unsupported' | 'hub_url_missing'

export type AcpProcessState = 'running' | 'awaiting_ask' | 'warm' | 'standby'

export type AcpTurnStatus = 'running' | 'awaiting_ask' | 'completed' | 'failed' | 'aborted'

export interface AcpTurnToolCall {
  toolCallId: string
  title?: string
  kind?: string
  status?: string
  startedAt?: number
  updatedAt?: number
  inputPreview?: string
  outputPreview?: string
}

export interface AcpTurnUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  thoughtTokens?: number
  totalTokens: number
}

export interface AcpTurnTrace {
  /** Stable turn ID (also emitted as `AssistantMessage.responseId` and persisted in KV for `acp.inspect`). */
  turnId: string
  taskId: number
  attempt: number
  agentId: string
  agentName: string
  /** Canonical model ref (`acp/<agentId>/<modelId>`). */
  model: string
  /** Upstream raw model ID (or `'default'`). */
  upstreamModelId: string
  thinkingLevel?: string
  nodeId: string
  cwd: string
  status: AcpTurnStatus
  /** Currently active tool title/kind while running; omitted once settled. */
  currentTool?: string
  /** Number of tool calls completed/settled so far in this turn. */
  completedToolCount: number
  toolCalls: AcpTurnToolCall[]
  thoughtSummary?: string
  outputPreview: string
  usage?: AcpTurnUsage
  /** Latest rolling upstream context occupancy (`usage_update.used` / `usage_update.size`) observed for this turn. */
  contextUsed?: number
  contextSize?: number
  lastError?: string
  mcpStatus: AcpMcpStatus
  /** Exact `AssistantMessage.timestamp` emitted by the ACP provider (for timeline correlation). */
  assistantTimestamp: number
  startedAt: number
  updatedAt: number
  finishedAt?: number
}

export interface AcpBindingSummary {
  agentId: string
  agentName: string
  nodeId: string
  cwd: string
  mcpStatus: AcpMcpStatus
  contextUsed?: number
  contextSize?: number
  updatedAt: number
}

/** Public durable sessionDoc (`acp_turns`, `{ public: true, durable: true }`). */
export interface AcpTurnsSessionDoc {
  activeTurn: AcpTurnTrace | null
  /** Archived turns in chronological order (newest last, capped at `ACP_TURNS_MAX_ARCHIVED = 50`). */
  turns: AcpTurnTrace[]
  /** Last known binding summary (persists across restarts so standby UI still displays honest `mcpStatus`). */
  lastBinding?: AcpBindingSummary
}

/** Public ephemeral sessionDoc (`acp_runtime`, `{ public: true, durable: false }`). */
export interface AcpSessionRuntimeDoc {
  agentId: string
  agentName: string
  nodeId: string
  cwd: string
  processState: AcpProcessState
  mcpStatus: AcpMcpStatus
  contextUsed?: number
  contextSize?: number
  updatedAt: number
}

/** Private durable sessionDoc (`acp_session`, `{ public: false, durable: true }`). */
export interface AcpConversationBinding {
  readonly agentId: string
  readonly acpSessionId: string
  readonly nodeId: string
  readonly cwd: string
  /** Count of non-system messages (`role !== 'system'`) already absorbed by this ACP session. */
  readonly syncedNonSystemCount: number
  /** SHA-256 hex digest of the absorbed non-system message prefix. */
  readonly syncedNonSystemHash: string
  /** Fingerprint of Hub URL + MCP allowActions used when this ACP session was opened. */
  readonly mcpAllowKey: string
  /** Honest MCP mount status on this binding. */
  readonly mcpStatus: AcpMcpStatus
  /** Flushed `true` before sending `session/prompt`; reset `false` on normal settlement. */
  readonly inFlight: boolean
  readonly resumable: boolean
  readonly loadable: boolean
  /** Last archived `turnId` already summarized for a subsequent non-ACP LLM turn. */
  readonly lastLlmSummarizedTurnId?: string
}
