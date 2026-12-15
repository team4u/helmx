import {
  CONVERSATION_LIST_SORTS,
  CONVERSATION_STATUSES,
  HelmxError,
  isConversationStatus,
  type ConversationListFilter,
  type ConversationListSort,
  type ConversationOwnership,
  type ConversationSummary,
} from '@helmx/protocol'
import { parseSearchTerms, validateSearchOptions, type SearchOptions } from '../fts-search.js'

export interface ConversationGuardDeps {
  readonly conversations: {
    listConversations?(filter?: ConversationListFilter): ConversationSummary[]
    getConversation(conversationId: number): ConversationSummary
  }
}
export interface ConversationMutationAccess {
  readonly expectedStateSeq?: number
  readonly assertExpectedStateSeq?: () => void
}
export interface ConversationListQueryInput {
  readonly profileId?: string; readonly status?: string; readonly tag?: string; readonly ownedBy?: string
  readonly parentConversationId?: number; readonly topLevelOnly?: boolean; readonly all?: boolean
  readonly q?: string; readonly nodeId?: string; readonly cwd?: string; readonly sort?: string
  readonly limit?: number; readonly offset?: number
}

export function assertValidConversationOwnership(ownedBy: unknown, field = 'ownedBy'): ConversationOwnership {
  if (ownedBy !== 'human' && ownedBy !== 'helmx') {
    throw new HelmxError('validation_error', `invalid conversation ownership (${field}): expected 'human' | 'helmx', got ${String(ownedBy)}`, 400, { field, ownedBy })
  }
  return ownedBy
}

export function assertNotSelfConversationId(
  callerConversationId: number | undefined, targetConversationId: number, actionLabel: string, details?: Record<string, unknown>,
): void {
  if (callerConversationId !== undefined && callerConversationId === targetConversationId) {
    throw new HelmxError('self_mutation_forbidden', `conversation ${targetConversationId} cannot invoke ${actionLabel} on itself`, 409, { conversationId: targetConversationId, ...details })
  }
}

export function assertConversationExpectedStateSeq(
  getConversation: (conversationId: number) => ConversationSummary, targetConversationId: number, expectedStateSeq: number | undefined,
): void {
  if (expectedStateSeq === undefined) return
  const current = getConversation(targetConversationId)
  if (current.stateChangeSeq !== expectedStateSeq) {
    throw new HelmxError('state_seq_conflict', `conversation ${targetConversationId} authoritative watermark ${current.stateChangeSeq} does not match expected ${expectedStateSeq}`, 409, {
      conversationId: targetConversationId, currentSeq: current.stateChangeSeq, expectedSeq: expectedStateSeq,
    })
  }
}

export function resolveConversationMutationAccess(
  deps: Pick<ConversationGuardDeps, 'conversations'>, targetConversationId: number,
  options?: { checkSubtree?: boolean; expectedStateSeq?: number },
): ConversationMutationAccess {
  const expectedStateSeq = options?.expectedStateSeq
  if (expectedStateSeq !== undefined && (!Number.isSafeInteger(expectedStateSeq) || expectedStateSeq < 0)) {
    throw new HelmxError('validation_error', `expectedStateSeq must be a non-negative safe integer: got ${String(expectedStateSeq)}`, 400, { expectedStateSeq })
  }
  if (expectedStateSeq === undefined) return {}
  const assertExpectedStateSeq = (): void => assertConversationExpectedStateSeq((id) => deps.conversations.getConversation(id), targetConversationId, expectedStateSeq)
  assertExpectedStateSeq()
  return { expectedStateSeq, assertExpectedStateSeq }
}

export function resolveExplicitConversationOwnership(explicitOwnedBy: ConversationOwnership | undefined): ConversationOwnership | undefined {
  return explicitOwnedBy !== undefined ? assertValidConversationOwnership(explicitOwnedBy) : undefined
}

const SEARCH_OPTION_KEYS = ['conversationId', 'profileId', 'ownedBy', 'topLevelOnly', 'tag', 'updatedAfter', 'updatedBefore', 'limit', 'offset', 'maxPerConversation'] as const

export function normalizeConversationSearchInput(query: unknown, options?: SearchOptions): { query: string; options: SearchOptions | undefined } {
  if (typeof query !== 'string') throw new HelmxError('validation_error', 'search query must be a string', 400)
  if (!query.trim() || parseSearchTerms(query).terms.length === 0) throw new HelmxError('validation_error', 'q cannot be empty', 400)
  const validated = validateSearchOptions(options)
  if (!validated) return { query, options: undefined }
  const normalized: Record<string, unknown> = {}
  for (const k of SEARCH_OPTION_KEYS) { if (validated[k] !== undefined) normalized[k] = validated[k] }
  return { query, options: Object.keys(normalized).length > 0 ? (normalized as SearchOptions) : undefined }
}

export function normalizeConversationListFilter(input: ConversationListQueryInput): ConversationListFilter {
  const { status, ownedBy, parentConversationId, topLevelOnly, all, q, nodeId, cwd, sort, limit, offset } = input
  if (status !== undefined && !isConversationStatus(status)) throw new HelmxError('validation_error', `status must be ${CONVERSATION_STATUSES.join('|')}`, 400)
  if (ownedBy !== undefined && ownedBy !== 'human' && ownedBy !== 'helmx') throw new HelmxError('validation_error', 'ownedBy must be human|helmx', 400)
  if (parentConversationId !== undefined && (!Number.isSafeInteger(parentConversationId) || parentConversationId < 1)) {
    throw new HelmxError('validation_error', 'parent must be a positive integer conversation ID', 400)
  }
  if (all === true && parentConversationId !== undefined) throw new HelmxError('validation_error', 'all and parentConversationId are mutually exclusive: cannot specify both full listing and parent conversation filter', 400)
  if (topLevelOnly === true && parentConversationId !== undefined) throw new HelmxError('validation_error', 'topLevelOnly and parentConversationId are mutually exclusive', 400)
  if (topLevelOnly === true && all === true) throw new HelmxError('validation_error', 'topLevelOnly and all are mutually exclusive', 400)
  for (const [k, v] of [['q', q], ['nodeId', nodeId], ['cwd', cwd]] as const) {
    if (v !== undefined && (typeof v !== 'string' || !v.trim())) throw new HelmxError('validation_error', `${k} must be a non-empty string`, 400)
  }
  if (sort !== undefined && !(CONVERSATION_LIST_SORTS as readonly string[]).includes(sort)) {
    throw new HelmxError('validation_error', `sort must be ${CONVERSATION_LIST_SORTS.join('|')}`, 400)
  }
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 500)) {
    throw new HelmxError('validation_error', 'limit must be an integer between 1 and 500', 400)
  }
  if (offset !== undefined && (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > 100_000)) {
    throw new HelmxError('validation_error', 'offset must be an integer between 0 and 100000', 400)
  }
  const effectiveTopLevel = topLevelOnly ?? (parentConversationId === undefined && all !== true ? true : undefined)
  const effectiveOwner: ConversationOwnership | undefined =
    ownedBy ?? (parentConversationId === undefined && all !== true && input.tag === undefined && topLevelOnly !== false ? 'human' : undefined)
  return {
    ...(input.profileId !== undefined ? { profileId: input.profileId } : {}),
    ...(input.tag !== undefined ? { tag: input.tag } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(effectiveOwner !== undefined ? { ownedBy: effectiveOwner } : {}),
    ...(parentConversationId !== undefined ? { parentConversationId } : {}),
    ...(effectiveTopLevel === true ? { topLevelOnly: true } : {}),
    ...(q !== undefined ? { q } : {}),
    ...(nodeId !== undefined ? { nodeId } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(sort !== undefined ? { sort: sort as ConversationListSort } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(offset !== undefined ? { offset } : {}),
  }
}
