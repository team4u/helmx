/**
 * Conversation domain guards and query normalizers:
 *
 * Single source of truth shared by HTTP routes (`@helmx/hub-http` `conversation-routes.ts`),
 * kernel `ConversationService` (`runtime/conversation-service.ts`), and `core:conversations.*`
 * actions (`runtime/core-actions/`):
 * - Optional CAS `expectedStateSeq` verification shared across human and agent callers;
 * - Self-mutation guard: forbids a conversation from invoking destructive `continue`/`abort`/`reset`/
 *   `delete`/`bulk_delete` or self-approving `asks.answer` on itself (`409 self_mutation_forbidden`);
 * - Create/fork ownership validation: honors explicit `'human' | 'helmx'` or inherits defaults cleanly;
 * - Search query/option validation and list filter normalization shared across HTTP and core actions.
 */
import {
  CONVERSATION_LIST_SORTS,
  CONVERSATION_STATUSES,
  HelmxError,
  isConversationStatus,
  type ConversationListFilter,
  type ConversationListSort,
  type ConversationOwnership,
  type ConversationSummary,
  type PluginActionContext,
} from '@helmx/protocol'
import { parseSearchTerms, validateSearchOptions, type SearchOptions } from '../fts-search.js'

export interface ConversationGuardDeps {
  readonly ownership?: { getOwnership(conversationId: number): ConversationOwnership }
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
  readonly profileId?: string
  readonly status?: string
  readonly tag?: string
  readonly ownedBy?: string
  readonly parentConversationId?: number
  readonly topLevelOnly?: boolean
  readonly all?: boolean
  readonly q?: string
  readonly nodeId?: string
  readonly cwd?: string
  readonly sort?: string
  readonly limit?: number
  readonly offset?: number
}

/** Assert valid `'human' | 'helmx'` ownership value when explicitly provided. */
export function assertValidConversationOwnership(
  ownedBy: unknown,
  field = 'ownedBy',
): ConversationOwnership {
  if (ownedBy !== 'human' && ownedBy !== 'helmx') {
    throw new HelmxError(
      'validation_error',
      `invalid conversation ownership (${field}): expected 'human' | 'helmx', got ${String(ownedBy)}`,
      400,
      { field, ownedBy },
    )
  }
  return ownedBy
}

/** Forbid a session or scoped process caller from invoking destructive self-mutations (`409 self_mutation_forbidden`). */
export function assertNotSelfConversationId(
  callerConversationId: number | undefined,
  targetConversationId: number,
  actionLabel: string,
  details?: Record<string, unknown>,
): void {
  if (callerConversationId !== undefined && callerConversationId === targetConversationId) {
    throw new HelmxError(
      'self_mutation_forbidden',
      `conversation ${targetConversationId} cannot invoke ${actionLabel} on itself`,
      409,
      { conversationId: targetConversationId, ...details },
    )
  }
}

/** Forbid a session from invoking destructive `continue`/`abort`/`reset`/`delete`/`bulk_delete` on itself (`409 self_mutation_forbidden`). */
export function assertNotSelfConversationMutation(
  context: PluginActionContext,
  targetConversationId: number,
  actionId: string,
): void {
  assertNotSelfConversationId(
    context.conversationId,
    targetConversationId,
    `core:conversations.${actionId}`,
    { actionId },
  )
}

/** Validate optional `expectedStateSeq` CAS watermark shape at boundary (`400 validation_error`). */
function assertOptionalExpectedStateSeq(expectedStateSeq: number | undefined): void {
  if (
    expectedStateSeq !== undefined &&
    (!Number.isSafeInteger(expectedStateSeq) || expectedStateSeq < 0)
  ) {
    throw new HelmxError(
      'validation_error',
      `expectedStateSeq must be a non-negative safe integer: got ${String(expectedStateSeq)}`,
      400,
      { expectedStateSeq },
    )
  }
}

/** Verify CAS watermark against live conversation `stateChangeSeq` (`409 state_seq_conflict` on mismatch). */
export function assertConversationExpectedStateSeq(
  getConversation: (conversationId: number) => ConversationSummary,
  targetConversationId: number,
  expectedStateSeq: number | undefined,
): void {
  if (expectedStateSeq === undefined) return
  const current = getConversation(targetConversationId)
  if (current.stateChangeSeq !== expectedStateSeq) {
    throw new HelmxError(
      'state_seq_conflict',
      `conversation ${targetConversationId} authoritative watermark ${current.stateChangeSeq} does not match expected ${expectedStateSeq}`,
      409,
      {
        conversationId: targetConversationId,
        currentSeq: current.stateChangeSeq,
        expectedSeq: expectedStateSeq,
      },
    )
  }
}

/**
 * Validate optional CAS `expectedStateSeq` on a conversation mutation and return a synchronous
 * commit-time re-check closure (`assertBeforeCommit`). Full agent-human parity allows both
 * `human` and `helmx` sessions as well as `process` tokens to mutate any conversation.
 */
export function resolveConversationMutationAccess(
  deps: Pick<ConversationGuardDeps, 'conversations'>,
  _context: PluginActionContext,
  targetConversationId: number,
  options?: { checkSubtree?: boolean; expectedStateSeq?: number },
): ConversationMutationAccess {
  const expectedStateSeq = options?.expectedStateSeq
  assertOptionalExpectedStateSeq(expectedStateSeq)
  if (expectedStateSeq === undefined) {
    return {}
  }
  const assertExpectedStateSeq = (): void => {
    assertConversationExpectedStateSeq(
      (id) => deps.conversations.getConversation(id),
      targetConversationId,
      expectedStateSeq,
    )
  }
  assertExpectedStateSeq()
  return { expectedStateSeq, assertExpectedStateSeq }
}

/**
 * Resolve ownership for conversation creation/forking invoked from an action context:
 * validates explicit `'human' | 'helmx'` when supplied, or returns `undefined` so `createConversation`
 * defaults to `'human'` (or inherits parent ownership) and `forkConversation` inherits source ownership.
 */
function resolveDerivedConversationOwnership(
  explicitOwnedBy: ConversationOwnership | undefined,
): ConversationOwnership | undefined {
  return explicitOwnedBy !== undefined ? assertValidConversationOwnership(explicitOwnedBy) : undefined
}

export function resolveCreateConversationOwnership(
  _deps: Pick<ConversationGuardDeps, 'ownership'>,
  _context: PluginActionContext,
  explicitOwnedBy?: ConversationOwnership,
): ConversationOwnership | undefined {
  return resolveDerivedConversationOwnership(explicitOwnedBy)
}

export function resolveForkConversationOwnership(
  _deps: Pick<ConversationGuardDeps, 'ownership'>,
  _context: PluginActionContext,
  explicitOwnedBy?: ConversationOwnership,
): ConversationOwnership | undefined {
  return resolveDerivedConversationOwnership(explicitOwnedBy)
}

/**
 * Single-source boundary validation for conversation full-text search (shared across HTTP
 * `GET /api/search`, `core:conversations.search`, and `ConversationService.search`).
 */
export function normalizeConversationSearchInput(
  query: unknown,
  options?: SearchOptions,
): { query: string; options: SearchOptions | undefined } {
  if (typeof query !== 'string') {
    throw new HelmxError('validation_error', 'search query must be a string', 400)
  }
  if (query.trim().length === 0 || parseSearchTerms(query).terms.length === 0) {
    throw new HelmxError('validation_error', 'q cannot be empty', 400)
  }
  const validated = validateSearchOptions(options)
  if (validated === undefined) {
    return { query, options: undefined }
  }
  const normalized: SearchOptions = {
    ...(validated.conversationId !== undefined ? { conversationId: validated.conversationId } : {}),
    ...(validated.profileId !== undefined ? { profileId: validated.profileId } : {}),
    ...(validated.ownedBy !== undefined ? { ownedBy: validated.ownedBy } : {}),
    ...(validated.topLevelOnly !== undefined ? { topLevelOnly: validated.topLevelOnly } : {}),
    ...(validated.tag !== undefined ? { tag: validated.tag } : {}),
    ...(validated.updatedAfter !== undefined ? { updatedAfter: validated.updatedAfter } : {}),
    ...(validated.updatedBefore !== undefined ? { updatedBefore: validated.updatedBefore } : {}),
    ...(validated.limit !== undefined ? { limit: validated.limit } : {}),
    ...(validated.offset !== undefined ? { offset: validated.offset } : {}),
    ...(validated.maxPerConversation !== undefined
      ? { maxPerConversation: validated.maxPerConversation }
      : {}),
  }
  return {
    query,
    options: Object.keys(normalized).length > 0 ? normalized : undefined,
  }
}

/**
 * Single-source conversation list filter normalization (shared across HTTP `GET /api/conversations`
 * and `core:conversations.list`): enforces mutually exclusive query flags and low-noise defaults
 * (top-level `human` conversations unless `parentConversationId`, `all`, `tag`, `ownedBy`, or
 * `topLevelOnly=false` is explicitly provided).
 */
export function normalizeConversationListFilter(
  input: ConversationListQueryInput,
): ConversationListFilter {
  const status = input.status
  if (status !== undefined && !isConversationStatus(status)) {
    throw new HelmxError('validation_error', `status must be ${CONVERSATION_STATUSES.join('|')}`, 400)
  }
  if (input.ownedBy !== undefined && input.ownedBy !== 'human' && input.ownedBy !== 'helmx') {
    throw new HelmxError('validation_error', 'ownedBy must be human|helmx', 400)
  }
  if (
    input.parentConversationId !== undefined &&
    (!Number.isSafeInteger(input.parentConversationId) || input.parentConversationId < 1)
  ) {
    throw new HelmxError('validation_error', 'parent must be a positive integer conversation ID', 400)
  }
  if (input.all === true && input.parentConversationId !== undefined) {
    throw new HelmxError(
      'validation_error',
      'all and parentConversationId are mutually exclusive: cannot specify both full listing and parent conversation filter',
      400,
    )
  }
  if (input.topLevelOnly === true && input.parentConversationId !== undefined) {
    throw new HelmxError('validation_error', 'topLevelOnly and parentConversationId are mutually exclusive', 400)
  }
  if (input.topLevelOnly === true && input.all === true) {
    throw new HelmxError('validation_error', 'topLevelOnly and all are mutually exclusive', 400)
  }
  if (input.q !== undefined && (typeof input.q !== 'string' || input.q.trim() === '')) {
    throw new HelmxError('validation_error', 'q must be a non-empty string', 400)
  }
  if (input.nodeId !== undefined && (typeof input.nodeId !== 'string' || input.nodeId.trim() === '')) {
    throw new HelmxError('validation_error', 'nodeId must be a non-empty string', 400)
  }
  if (input.cwd !== undefined && (typeof input.cwd !== 'string' || input.cwd.trim() === '')) {
    throw new HelmxError('validation_error', 'cwd must be a non-empty string', 400)
  }
  let sort: ConversationListSort | undefined
  if (input.sort !== undefined) {
    if (!(CONVERSATION_LIST_SORTS as readonly string[]).includes(input.sort)) {
      throw new HelmxError('validation_error', `sort must be ${CONVERSATION_LIST_SORTS.join('|')}`, 400)
    }
    sort = input.sort as ConversationListSort
  }
  if (
    input.limit !== undefined &&
    (typeof input.limit !== 'number' || !Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 500)
  ) {
    throw new HelmxError('validation_error', 'limit must be an integer between 1 and 500', 400)
  }
  if (
    input.offset !== undefined &&
    (typeof input.offset !== 'number' ||
      !Number.isSafeInteger(input.offset) ||
      input.offset < 0 ||
      input.offset > 100_000)
  ) {
    throw new HelmxError('validation_error', 'offset must be an integer between 0 and 100000', 400)
  }

  const effectiveTopLevelOnly =
    input.topLevelOnly !== undefined
      ? input.topLevelOnly
      : input.parentConversationId === undefined && input.all !== true
        ? true
        : undefined
  const effectiveOwnedBy: ConversationOwnership | undefined =
    input.ownedBy !== undefined
      ? input.ownedBy
      : input.parentConversationId === undefined &&
          input.all !== true &&
          input.tag === undefined &&
          input.topLevelOnly !== false
        ? 'human'
        : undefined

  return {
    ...(input.profileId !== undefined ? { profileId: input.profileId } : {}),
    ...(input.tag !== undefined ? { tag: input.tag } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(effectiveOwnedBy !== undefined ? { ownedBy: effectiveOwnedBy } : {}),
    ...(input.parentConversationId !== undefined
      ? { parentConversationId: input.parentConversationId }
      : {}),
    ...(effectiveTopLevelOnly === true ? { topLevelOnly: true } : {}),
    ...(input.q !== undefined ? { q: input.q } : {}),
    ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
    ...(sort !== undefined ? { sort } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    ...(input.offset !== undefined ? { offset: input.offset } : {}),
  }
}
