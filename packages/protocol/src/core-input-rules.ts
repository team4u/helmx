/**
 * Shared cross-field input validation rules consumed by CLI, Hub-HTTP, and Kernel
 * so client-side fast-fail validation never drifts from server-side boundaries.
 */
import { MODEL_REF_PATTERN } from './assets.js'
import { CONVERSATION_DETAIL_VIEWS, MAX_CONVERSATION_DETAIL_LIMIT, MAX_CONVERSATION_DETAIL_TURNS, MODEL_THINKING_LEVELS } from './conversation.js'

export const FORWARD_ID_PATTERN = '^fwd-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
export const FORWARD_ID_REGEX = new RegExp(FORWARD_ID_PATTERN)

export function isValidForwardId(value: unknown): value is string {
  return typeof value === 'string' && FORWARD_ID_REGEX.test(value)
}

export type InputRuleFail = (message: string, code: string) => never

const RUNTIME_MODEL_THINKING_VALUES = ['', ...MODEL_THINKING_LEVELS] as const

function checkEnum<T extends string>(value: unknown, allowed: readonly T[], flagName: string, fail: InputRuleFail): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    fail(`--${flagName} must be one of ${allowed.join('|')}, got "${String(value)}"`, 'invalid_flag_value')
  }
  return value as T
}

export function validateConversationPaginationInput(
  input: { limit?: unknown; turns?: unknown; view?: unknown; cursor?: unknown; aroundEntryId?: unknown; q?: unknown; fromEntryId?: unknown; throughEntryId?: unknown },
  fail: InputRuleFail,
): { limit?: number; turns?: number; view?: (typeof CONVERSATION_DETAIL_VIEWS)[number] } {
  const { limit, turns, view, aroundEntryId, cursor, q, fromEntryId, throughEntryId } = input
  if (q !== undefined && (view !== 'outline' || typeof q !== 'string' || !q.trim() || q.length > 256)) {
    fail('--q requires --view outline and 1 to 256 characters of non-blank text', 'invalid_flag_value')
  }
  if ((view === 'dialogue' || view === 'outline') && limit !== undefined) {
    fail(`--view ${view} uses --turns and cannot be combined with --limit`, 'invalid_flag_value')
  }
  if (view === 'process') {
    if (turns !== undefined || typeof fromEntryId !== 'number' || !Number.isSafeInteger(fromEntryId) || fromEntryId < 1 ||
        typeof throughEntryId !== 'number' || !Number.isSafeInteger(throughEntryId) || throughEntryId < fromEntryId) {
      fail('--view process requires ordered positive --from-entry-id and --through-entry-id and cannot use --turns', 'invalid_flag_value')
    }
    if (typeof aroundEntryId === 'number' && (aroundEntryId < fromEntryId || aroundEntryId > throughEntryId)) {
      fail('--around-entry-id must be inside the requested process range', 'invalid_flag_value')
    }
  } else if (fromEntryId !== undefined || throughEntryId !== undefined) {
    fail('--from-entry-id and --through-entry-id require --view process', 'invalid_flag_value')
  }
  if (view === 'summary' && (limit !== undefined || turns !== undefined || cursor !== undefined || aroundEntryId !== undefined)) {
    fail('--view summary cannot be combined with timeline pagination flags', 'invalid_flag_value')
  }
  if (aroundEntryId !== undefined && (cursor !== undefined || typeof aroundEntryId !== 'number' || !Number.isSafeInteger(aroundEntryId) || aroundEntryId < 1)) {
    fail('--around-entry-id requires a positive integer and cannot be combined with --cursor', 'invalid_flag_value')
  }
  if (limit !== undefined && turns !== undefined) {
    fail('--limit and --turns are mutually exclusive', 'invalid_flag_value')
  }
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_CONVERSATION_DETAIL_LIMIT)) {
    fail(`--limit must be an integer between 1 and 500, got "${String(limit)}"`, 'invalid_flag_value')
  }
  if (turns !== undefined && (typeof turns !== 'number' || !Number.isSafeInteger(turns) || turns < 1 || turns > MAX_CONVERSATION_DETAIL_TURNS)) {
    fail(`--turns must be an integer between 1 and 50, got "${String(turns)}"`, 'invalid_flag_value')
  }
  return {
    ...(limit !== undefined ? { limit } : {}),
    ...(turns !== undefined ? { turns } : {}),
    ...(view !== undefined ? { view: checkEnum(view, CONVERSATION_DETAIL_VIEWS, 'view', fail) } : {}),
  }
}

export function validateConversationRuntimeModelInput(
  input: Record<string, unknown>,
  fail: InputRuleFail,
): { model: null } | { model: string; thinkingLevel?: string; resetOnRunEnd?: boolean } {
  const model = input['model']
  const thinkingLevel = input['thinkingLevel']
  const resetOnRunEnd = input['resetOnRunEnd']
  if (model === null) {
    if (thinkingLevel !== undefined || resetOnRunEnd !== undefined) {
      fail('--model null cannot be combined with --thinking or --reset-on-run-end', 'conflicting_flags')
    }
    return { model: null }
  }
  if (typeof model !== 'string' || model.trim() === '') {
    fail('--model <provider/model|tier/<id>|null> is required', 'missing_required_flag')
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
