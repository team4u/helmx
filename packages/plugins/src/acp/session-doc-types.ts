/**
 * Browser-safe sessionDoc & runtime status types shared between `builtin:acp` server (`provider.ts`, `pool.ts`)
 * and `builtin:acp` client UI (`client/**`).
 *
 * Strictly zero Node imports and zero runtime `@helmx/protocol` imports so plugin client bundles stay lightweight.
 */
import type {
  ExternalTurnArchiveDoc,
  ExternalTurnLiveDoc,
  ExternalTurnSteeredInput,
  ExternalTurnToolStep,
  ExternalTurnTrace,
} from '@helmx/protocol'

export const ACP_SESSION_DOC = 'acp_session' as const
export const ACP_TURNS_DOC = 'acp_turns' as const
export const ACP_RUNTIME_DOC = 'acp_runtime' as const
export const ACP_TURNS_MAX_ARCHIVED = 50

export type AcpMcpStatus = 'mounted' | 'unsupported' | 'hub_url_missing'

export type AcpProcessState = 'running' | 'awaiting_ask' | 'warm' | 'standby'

export type AcpTurnStatus = 'running' | 'awaiting_ask' | 'completed' | 'failed' | 'aborted'

export interface AcpTurnUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  thoughtTokens?: number
  totalTokens: number
}

export interface AcpTurnTrace extends ExternalTurnTrace {
  /** Stable turn ID (also emitted as `AssistantMessage.responseId`). */
  turnId: string
  taskId: number
  attempt: number
  /** Exact `AssistantMessage.timestamp` emitted by the ACP provider (for timeline correlation). */
  assistantTimestamp: number
  /** Committed `pi.assistant` entry ID stamped on `conversation.entry` (used for `helmx.rewind` pruning). */
  assistantEntryId?: number
  /** Normalized native-aligned tool steps spliced into the conversation timeline by `afterContentIndex`. */
  toolSteps: ExternalTurnToolStep[]
  /** Mid-turn steered user entries absorbed during this turn, anchored by `afterContentIndex`. */
  steeredInputs?: ExternalTurnSteeredInput[]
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
  usage?: AcpTurnUsage
  /** Latest rolling upstream context occupancy (`usage_update.used` / `usage_update.size`) observed for this turn. */
  contextUsed?: number
  contextSize?: number
  lastError?: string
  mcpStatus: AcpMcpStatus
  startedAt: number
  updatedAt: number
  finishedAt?: number
  /**
   * `completionSeq` of the ordinary LLM run that received this turn's workspace summary; written when the
   * summary is injected, so that run keeps it on every model request and no later run receives it twice.
   */
  llmHandedOverAt?: number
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

/**
 * Public durable sessionDoc (`acp_turns`, `{ public: true, durable: true }`).
 * Written only on turn settlement, reset/rewind invalidation, or idle occupancy updates on `lastBinding`
 * (never mid-turn, keeping SQLite churn zero and `settledTimelinePrefix` strictly stable).
 */
export interface AcpTurnsSessionDoc extends ExternalTurnArchiveDoc {
  /** Archived turns in chronological order (newest last, capped at `ACP_TURNS_MAX_ARCHIVED = 50`). */
  turns: AcpTurnTrace[]
  /** Last known binding summary (persists across restarts so standby UI still displays honest `mcpStatus`). */
  lastBinding?: AcpBindingSummary
}

/**
 * Public ephemeral sessionDoc (`acp_runtime`, `{ public: true, durable: false }`).
 * Holds live process/MCP/occupancy state and the in-flight `activeTurn` (null when idle).
 */
export interface AcpSessionRuntimeDoc extends ExternalTurnLiveDoc {
  agentId: string
  agentName: string
  nodeId: string
  cwd: string
  processState: AcpProcessState
  mcpStatus: AcpMcpStatus
  contextUsed?: number
  contextSize?: number
  activeTurn: AcpTurnTrace | null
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
  /** Digest of the rendered opening prefix, including the empty prefix. */
  readonly sessionContextHash: string
  /** Fingerprint of Hub URL + MCP allowActions used when this ACP session was opened. */
  readonly mcpAllowKey: string
  /** Honest MCP mount status on this binding. */
  readonly mcpStatus: AcpMcpStatus
  /** Flushed `true` before sending `session/prompt`; reset `false` on normal settlement. */
  readonly inFlight: boolean
  readonly resumable: boolean
  readonly loadable: boolean
}
