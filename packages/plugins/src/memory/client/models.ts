/**
 * Pure data-model helpers for the builtin:memory client (no component exports —
 * Fast Refresh friendly; display copy lives in copy.ts).
 */

/** Client-side mirrors of caps in `memory/store.ts` (parity is asserted in tests). */
export const MAX_MEMORY_CHARS = 4_000
export const MAX_TOPIC_CHARS = 8_000
export const MAX_TOPIC_DESCRIPTION_CHARS = 120
export const MAX_TOPICS_PER_PROFILE = 32
export const CORE_TARGET_VALUE = 'MEMORY.md' as const
export const DREAM_SKIP_REASON_AGENT_TURN_UNSUPPORTED = 'agent_turn_model_unsupported' as const

export interface MemoryTopicSummary {
  topic: string
  description: string
  chars: number
  updatedAt: number
}

export interface MemoryGetResult {
  profileId: string
  enabled: boolean
  content: string
  initialized: boolean
  topics?: MemoryTopicSummary[]
  topic?: string
  description?: string
}

/** Read subset of the backend `dream_status` action output the UI consumes. */
export interface DreamStatusResult {
  profileId?: string
  config: { enabled: boolean; hour: number; timezone: string }
  nextRunAt?: number
  running: string[]
  profiles: Array<{
    profileId: string
    enabled?: boolean
    candidateCount: number
    memoryChars: number | null
    topicCount?: number
    lastRun?: {
      lastRunAt?: number
      ran: boolean
      applied?: boolean
      conflict?: boolean
      reason?: string
      error?: string
    }
  }>
}

/** Read subset of the backend `dream` action output the UI consumes. */
export interface DreamRunResult {
  profileId: string
  ran: boolean
  reason?: string
  applied?: boolean
  conflict?: boolean
  consumed?: number
  topicsUpserted?: number
  topicsDeleted?: number
  topicCount?: number
}

/** Boundary shape check for the dream status payload before it reaches render. */
export function isDreamStatusResult(value: unknown): value is DreamStatusResult {
  if (value === null || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  const config = v.config
  if (config === null || typeof config !== 'object') return false
  const c = config as Record<string, unknown>
  if (typeof c.enabled !== 'boolean' || typeof c.hour !== 'number' || typeof c.timezone !== 'string') return false
  if (!Array.isArray(v.running) || !Array.isArray(v.profiles)) return false
  return true
}
