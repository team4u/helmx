import {
  HelmxError,
  type ConversationListFilter,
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

export function assertValidExpectedStateSeq(expectedStateSeq: number | undefined): void {
  if (expectedStateSeq !== undefined && (!Number.isSafeInteger(expectedStateSeq) || expectedStateSeq < 0)) {
    throw new HelmxError('validation_error', `expectedStateSeq must be a non-negative safe integer: got ${String(expectedStateSeq)}`, 400, { expectedStateSeq })
  }
}

export function resolveConversationMutationAccess(
  deps: Pick<ConversationGuardDeps, 'conversations'>, targetConversationId: number,
  options?: { expectedStateSeq?: number },
): ConversationMutationAccess {
  const expectedStateSeq = options?.expectedStateSeq
  assertValidExpectedStateSeq(expectedStateSeq)
  if (expectedStateSeq === undefined) return {}
  const assertExpectedStateSeq = (): void => assertConversationExpectedStateSeq((id) => deps.conversations.getConversation(id), targetConversationId, expectedStateSeq)
  assertExpectedStateSeq()
  return { expectedStateSeq, assertExpectedStateSeq }
}

const SEARCH_OPTION_KEYS = ['conversationId', 'conversationIds', 'profileId', 'ownedBy', 'topLevelOnly', 'tag', 'updatedAfter', 'updatedBefore', 'limit', 'offset', 'maxPerConversation'] as const

export function normalizeConversationSearchInput(query: unknown, options?: SearchOptions): { query: string; options: SearchOptions | undefined } {
  if (typeof query !== 'string') throw new HelmxError('validation_error', 'search query must be a string', 400)
  if (!query.trim() || parseSearchTerms(query).terms.length === 0) throw new HelmxError('validation_error', 'q cannot be empty', 400)
  const validated = validateSearchOptions(options)
  if (!validated) return { query, options: undefined }
  const normalized: Record<string, unknown> = {}
  for (const k of SEARCH_OPTION_KEYS) { if (validated[k] !== undefined) normalized[k] = validated[k] }
  return { query, options: Object.keys(normalized).length > 0 ? (normalized as SearchOptions) : undefined }
}
