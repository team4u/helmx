/**
 * Shared cross-field input validation rules consumed by CLI, Hub-HTTP, and Kernel
 * so client-side fast-fail validation never drifts from server-side boundaries.
 */
import { MODEL_REF_PATTERN } from './assets.js'
import { CONVERSATION_LIST_SORTS, CONVERSATION_STATUSES, MODEL_THINKING_LEVELS } from './conversation.js'

export const FORWARD_ID_PATTERN = '^fwd-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
export const FORWARD_ID_REGEX = new RegExp(FORWARD_ID_PATTERN)

export function isValidForwardId(value: unknown): value is string {
  return typeof value === 'string' && FORWARD_ID_REGEX.test(value)
}

export type InputRuleFail = (message: string, code: string) => never

const CONVERSATION_OWNERSHIPS = ['human', 'helmx'] as const
const RUNTIME_MODEL_THINKING_VALUES = ['', ...MODEL_THINKING_LEVELS] as const
const DETAIL_VIEWS = ['full', 'compact'] as const

function checkEnum<T extends string>(value: unknown, allowed: readonly T[], flagName: string, fail: InputRuleFail): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    fail(`--${flagName} must be one of ${allowed.join('|')}, got "${String(value)}"`, 'invalid_flag_value')
  }
  return value as T
}

export function validateConversationListFilterInput(
  input: Record<string, unknown>,
  fail: InputRuleFail,
): Record<string, unknown> {
  const all = input['all'] === true
  const topLevelOnly = input['topLevelOnly']
  const parent = input['parentConversationId']
  if (all && parent !== undefined) {
    fail(
      '--all and --parent are mutually exclusive: cannot list all conversations and filter direct children at the same time',
      'invalid_flag_value',
    )
  }
  if (topLevelOnly === true && parent !== undefined) {
    fail(
      '--top-level and --parent are mutually exclusive: cannot filter top-level conversations and direct children at the same time',
      'invalid_flag_value',
    )
  }
  if (topLevelOnly === true && all) {
    fail('--top-level and --all are mutually exclusive', 'invalid_flag_value')
  }
  if (parent !== undefined && (typeof parent !== 'number' || !Number.isSafeInteger(parent) || parent < 1)) {
    fail(`--parent must be a positive integer conversation ID, got "${String(parent)}"`, 'invalid_flag_value')
  }
  const next: Record<string, unknown> = { ...input }
  if (next['status'] !== undefined) next['status'] = checkEnum(next['status'], CONVERSATION_STATUSES, 'status', fail)
  if (next['ownedBy'] !== undefined) {
    next['ownedBy'] = checkEnum(next['ownedBy'], CONVERSATION_OWNERSHIPS, 'owned-by', fail)
  }
  if (next['sort'] !== undefined) {
    next['sort'] = checkEnum(next['sort'], CONVERSATION_LIST_SORTS, 'sort', fail)
  }
  const q = next['q']
  if (q !== undefined && (typeof q !== 'string' || q.trim() === '')) {
    fail('--q must be a non-empty string', 'invalid_flag_value')
  }
  const cwd = next['cwd']
  if (cwd !== undefined && (typeof cwd !== 'string' || cwd.trim() === '')) {
    fail('--cwd must be a non-empty string', 'invalid_flag_value')
  }
  const limit = next['limit']
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 500)) {
    fail(`--limit must be an integer between 1 and 500, got "${String(limit)}"`, 'invalid_flag_value')
  }
  const offset = next['offset']
  if (offset !== undefined && (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > 100_000)) {
    fail(`--offset must be an integer between 0 and 100000, got "${String(offset)}"`, 'invalid_flag_value')
  }
  if (input['all'] === false) delete next['all']
  return next
}

export function validateConversationPaginationInput(
  input: { limit?: unknown; turns?: unknown; view?: unknown },
  fail: InputRuleFail,
): { limit?: number; turns?: number; view?: 'full' | 'compact' } {
  const { limit, turns, view } = input
  if (limit !== undefined && turns !== undefined) {
    fail('--limit and --turns are mutually exclusive', 'invalid_flag_value')
  }
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 500)) {
    fail(`--limit must be an integer between 1 and 500, got "${String(limit)}"`, 'invalid_flag_value')
  }
  if (turns !== undefined && (typeof turns !== 'number' || !Number.isSafeInteger(turns) || turns < 1 || turns > 50)) {
    fail(`--turns must be an integer between 1 and 50, got "${String(turns)}"`, 'invalid_flag_value')
  }
  return {
    ...(limit !== undefined ? { limit } : {}),
    ...(turns !== undefined ? { turns } : {}),
    ...(view !== undefined ? { view: checkEnum(view, DETAIL_VIEWS, 'view', fail) } : {}),
  }
}

export function validateConversationRuntimeModelInput(
  input: Record<string, unknown>,
  fail: InputRuleFail,
): { clear: true } | { model: string; thinkingLevel?: string; resetOnRunEnd?: boolean } {
  const clear = input['clear']
  const model = input['model']
  const thinkingLevel = input['thinkingLevel']
  const resetOnRunEnd = input['resetOnRunEnd']
  if (clear === true) {
    if (model !== undefined || thinkingLevel !== undefined || resetOnRunEnd !== undefined) {
      fail('--clear cannot be combined with --model, --thinking, or --reset-on-run-end', 'conflicting_flags')
    }
    return { clear: true }
  }
  if (clear !== undefined) {
    fail(
      '--clear only accepts true to clear the runtime model override; omit --clear when setting --model',
      'invalid_flag_value',
    )
  }
  if (typeof model !== 'string' || model.trim() === '') {
    fail('either --model <provider/model|tier/<id>> or --clear is required', 'missing_required_flag')
  }
  const trimmedModel = model.trim()
  if (!MODEL_REF_PATTERN.test(trimmedModel)) {
    fail(`--model expects provider/model or tier/<id>, got "${model}"`, 'invalid_flag_value')
  }
  return {
    model: trimmedModel,
    ...(thinkingLevel !== undefined
      ? { thinkingLevel: checkEnum(thinkingLevel, RUNTIME_MODEL_THINKING_VALUES, 'thinking', fail) }
      : {}),
    ...(resetOnRunEnd !== undefined ? { resetOnRunEnd: Boolean(resetOnRunEnd) } : {}),
  }
}
