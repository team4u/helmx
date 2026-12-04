/**
 * Pure parsers and live view-model derivation for `builtin:btw` overlay (zero React/DOM deps).
 */
import type { BadgeTone, StatusLightTone } from '@helmx/ui'
import type { ConversationLive } from '@helmx/protocol/browser'
import type {
  BtwSessionSnapshot,
  BtwStatus,
  BtwToolCallStatus,
  BtwToolCallSummary,
  BtwUsageSummary,
} from './types.ts'

const VALID_STATUSES: ReadonlySet<string> = new Set<BtwStatus>([
  'working',
  'completed',
  'aborted',
  'error',
  'timeout',
])

const VALID_TOOL_STATUSES: ReadonlySet<string> = new Set<BtwToolCallStatus>([
  'running',
  'done',
  'error',
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function asNonNegInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined
}

function parseUsage(raw: unknown): BtwUsageSummary | undefined {
  if (!isPlainObject(raw)) return undefined
  const out: BtwUsageSummary = {}
  const input = asNonNegInt(raw['input'])
  const output = asNonNegInt(raw['output'])
  const cacheRead = asNonNegInt(raw['cacheRead'])
  const cacheWrite = asNonNegInt(raw['cacheWrite'])
  const totalTokens = asNonNegInt(raw['totalTokens'])
  if (input !== undefined) out.input = input
  if (output !== undefined) out.output = output
  if (cacheRead !== undefined) out.cacheRead = cacheRead
  if (cacheWrite !== undefined) out.cacheWrite = cacheWrite
  if (totalTokens !== undefined) out.totalTokens = totalTokens
  return Object.keys(out).length > 0 ? out : undefined
}

function parseToolCalls(raw: unknown): BtwToolCallSummary[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: BtwToolCallSummary[] = []
  for (const item of raw) {
    if (!isPlainObject(item)) return undefined
    const callId = typeof item['callId'] === 'string' ? item['callId'] : ''
    const name = typeof item['name'] === 'string' ? item['name'] : ''
    const status = typeof item['status'] === 'string' ? item['status'] : ''
    if (callId === '' || name === '' || !VALID_TOOL_STATUSES.has(status)) return undefined
    const summary = typeof item['summary'] === 'string' && item['summary'] !== '' ? item['summary'] : undefined
    out.push({
      callId,
      name,
      status: status as BtwToolCallStatus,
      ...(summary !== undefined ? { summary } : {}),
    })
  }
  return out
}

export function parseBtwSessionSnapshot(raw: unknown): BtwSessionSnapshot | null {
  if (!isPlainObject(raw)) return null
  const id = typeof raw['id'] === 'string' ? raw['id'] : ''
  const parentConversationId = raw['parentConversationId']
  const question = typeof raw['question'] === 'string' ? raw['question'] : ''
  const status = typeof raw['status'] === 'string' ? raw['status'] : ''
  const answer = typeof raw['answer'] === 'string' ? raw['answer'] : undefined
  const toolCalls = parseToolCalls(raw['toolCalls'])
  const prefixInherited = raw['prefixInherited']
  const startedAt = raw['startedAt']

  if (
    id === '' ||
    typeof parentConversationId !== 'number' ||
    !Number.isSafeInteger(parentConversationId) ||
    parentConversationId < 1 ||
    question === '' ||
    !VALID_STATUSES.has(status) ||
    answer === undefined ||
    toolCalls === undefined ||
    typeof prefixInherited !== 'boolean' ||
    typeof startedAt !== 'number' ||
    !Number.isFinite(startedAt)
  ) {
    return null
  }

  const btwConversationId =
    typeof raw['btwConversationId'] === 'number' &&
    Number.isSafeInteger(raw['btwConversationId']) &&
    raw['btwConversationId'] >= 1
      ? raw['btwConversationId']
      : undefined
  const model = typeof raw['model'] === 'string' && raw['model'] !== '' ? raw['model'] : undefined
  const settledAt =
    typeof raw['settledAt'] === 'number' && Number.isFinite(raw['settledAt']) ? raw['settledAt'] : undefined
  const durationMs =
    typeof raw['durationMs'] === 'number' && Number.isFinite(raw['durationMs']) && raw['durationMs'] >= 0
      ? raw['durationMs']
      : undefined
  const usage = parseUsage(raw['usage'])
  const error = typeof raw['error'] === 'string' && raw['error'] !== '' ? raw['error'] : undefined

  return {
    id,
    parentConversationId,
    question,
    status: status as BtwStatus,
    ...(btwConversationId !== undefined ? { btwConversationId } : {}),
    answer,
    toolCalls,
    ...(model !== undefined ? { model } : {}),
    prefixInherited,
    startedAt,
    ...(settledAt !== undefined ? { settledAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(usage !== undefined ? { usage } : {}),
    ...(error !== undefined ? { error } : {}),
  }
}

export function deriveLiveAnswer(
  snapshot: BtwSessionSnapshot | null,
  live: ConversationLive | undefined,
): string {
  if (snapshot === null) return ''
  if (snapshot.status === 'working' && live !== undefined && live.text !== '') {
    return live.text
  }
  return snapshot.answer
}

export function deriveLiveToolCalls(
  snapshot: BtwSessionSnapshot | null,
  live: ConversationLive | undefined,
): BtwToolCallSummary[] {
  if (snapshot === null) return []
  const merged = snapshot.toolCalls.map((t) => ({ ...t }))
  if (snapshot.status !== 'working' || live === undefined || live.tools.length === 0) {
    return merged
  }
  const indexById = new Map<string, number>()
  merged.forEach((item, index) => {
    indexById.set(item.callId, index)
  })
  for (const liveTool of live.tools) {
    const idx = indexById.get(liveTool.callId)
    if (idx === undefined) {
      indexById.set(liveTool.callId, merged.length)
      merged.push({
        callId: liveTool.callId,
        name: liveTool.toolName,
        status: liveTool.status,
      })
      continue
    }
    const existing = merged[idx]!
    merged[idx] = {
      ...existing,
      name: liveTool.toolName !== '' ? liveTool.toolName : existing.name,
      status: liveTool.status === 'done' || liveTool.status === 'error' ? liveTool.status : existing.status,
    }
  }
  return merged
}

export function btwStatusTone(status: BtwStatus): StatusLightTone {
  switch (status) {
    case 'working':
      return 'working'
    case 'completed':
      return 'done'
    case 'error':
    case 'timeout':
      return 'failed'
    case 'aborted':
      return 'idle'
  }
}

export function btwBadgeTone(status: BtwStatus): BadgeTone {
  switch (status) {
    case 'working':
      return 'accent'
    case 'completed':
      return 'ok'
    case 'error':
    case 'timeout':
      return 'err'
    case 'aborted':
      return 'neutral'
  }
}

export function isBtwOverlayVisible(
  inlinePromptOpen: boolean,
  snapshot: BtwSessionSnapshot | null,
): boolean {
  return inlinePromptOpen || snapshot !== null
}
