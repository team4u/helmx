/** Pure data-model helpers for the builtin:memory client (Fast Refresh friendly). */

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
export type MemoryScope = { profileId: string } | { projectId: string }
export type MemoryGetResult = MemoryScope & {
  enabled: boolean
  content: string
  initialized: boolean
  topics?: MemoryTopicSummary[]
  topic?: string
  description?: string
}
export interface DreamChange { before: string; after: string; truncated: boolean; at: number }
export interface DreamStatus {
  autoEnabled: boolean
  globalEnabled: boolean
  config: { enabled: boolean; hour: number; timezone: string }
  nextRunAt?: number
  running: boolean
  candidateCount: number
  lastRun?: { lastRunAt?: number; ran: boolean; applied?: boolean; conflict?: boolean; reason?: string; error?: string }
  lastChange?: DreamChange
}
export type DreamRunResult = MemoryScope & {
  ran: boolean
  reason?: string
  applied?: boolean
  conflict?: boolean
  consumed?: number
  topicsUpserted?: number
  topicsDeleted?: number
  topicCount?: number
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

function matchesScope(value: unknown, scope: MemoryScope): boolean {
  return record(value) && ('projectId' in scope ? value.projectId === scope.projectId : value.profileId === scope.profileId)
}

export function isMemoryResult(value: unknown, scope: MemoryScope, topic?: string): value is MemoryGetResult {
  return record(value) && matchesScope(value, scope) && value.topic === topic &&
    typeof value.enabled === 'boolean' && typeof value.content === 'string' &&
    (value.description === undefined || typeof value.description === 'string') &&
    (value.topics === undefined || (Array.isArray(value.topics) && value.topics.every((item) =>
      record(item) && typeof item.topic === 'string' && Number.isFinite(item.chars))))
}

export function isDreamRun(value: unknown, scope: MemoryScope): value is DreamRunResult {
  return record(value) && matchesScope(value, scope) && typeof value.ran === 'boolean' &&
    (value.applied === undefined || typeof value.applied === 'boolean') &&
    (value.conflict === undefined || typeof value.conflict === 'boolean') &&
    (value.reason === undefined || typeof value.reason === 'string')
}

export interface SearchHit { target: string; matches: { preview: string }[] }
export function readSearchHits(value: unknown, projectId: string): SearchHit[] | null {
  if (!record(value) || value.projectId !== projectId || !Array.isArray(value.results)) return null
  return value.results.every((hit) => record(hit) && typeof hit.target === 'string' &&
    (hit.projectId === undefined || hit.projectId === projectId) && Array.isArray(hit.matches) &&
    hit.matches.every((match) => record(match) && typeof match.preview === 'string')) ? value.results : null
}

export function readDreamStatus(value: unknown, scope: MemoryScope): DreamStatus | null {
  if (!record(value) || !record(value.config) || !Array.isArray(value.running)) return null
  const { enabled, hour, timezone } = value.config
  const project = 'projectId' in scope
  if ((project ? value.projectId : value.profileId) !== undefined && !matchesScope(value, scope)) return null
  const rows = project ? value.projects : value.profiles
  if (!Array.isArray(rows)) return null
  const row: unknown = rows.find((item) => matchesScope(item, scope))
  if (!record(row) || typeof row.candidateCount !== 'number' || typeof enabled !== 'boolean' ||
      typeof hour !== 'number' || typeof timezone !== 'string' ||
      (value.nextRunAt !== undefined && typeof value.nextRunAt !== 'number')) return null
  const autoEnabled = project ? row.autoEnabled : enabled
  const globalEnabled = project ? value.globalEnabled : enabled
  if (typeof autoEnabled !== 'boolean' || typeof globalEnabled !== 'boolean') return null
  const lastRun = row.lastRun
  if (lastRun !== undefined && (!record(lastRun) || typeof lastRun.ran !== 'boolean' ||
      (lastRun.lastRunAt !== undefined && !Number.isFinite(lastRun.lastRunAt)) ||
      (lastRun.applied !== undefined && typeof lastRun.applied !== 'boolean') ||
      (lastRun.reason !== undefined && typeof lastRun.reason !== 'string') ||
      (lastRun.error !== undefined && typeof lastRun.error !== 'string'))) return null
  const change = project ? row.lastChange : undefined
  if (change !== undefined && (!record(change) || typeof change.before !== 'string' || typeof change.after !== 'string' ||
      typeof change.truncated !== 'boolean' || !Number.isFinite(change.at))) return null
  return {
    autoEnabled, globalEnabled, config: { enabled, hour, timezone }, nextRunAt: value.nextRunAt,
    running: value.running.includes(project ? scope.projectId : scope.profileId),
    candidateCount: row.candidateCount, lastRun: lastRun as DreamStatus['lastRun'], lastChange: change as DreamChange | undefined,
  }
}
