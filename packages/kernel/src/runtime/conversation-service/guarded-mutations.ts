/**
 * Guarded-mutation primitives: the single source of truth for the automation red line re-check that runs
 * synchronously (zero awaits) right before an irreversible SDK action.
 *
 * Automated writes, deletion reservations and per-target rechecks use the same ownership rule.
 * Reservation failures name the whole subtree. Commit failures name the exact target.
 */

import type { ConversationOwnership, GuardedMutationExpectation } from '@helmx/protocol'
import { HelmxError } from '@helmx/protocol'
import { assertCurrentWatermark, assertValidExpectedStateSeq } from '../guards/conversation-guards.js'
import type { HelmxStore } from '../store.js'

export interface GuardedMutationHost {
  readonly store: HelmxStore
  /** Current ownership lookup (authoritative; `human` is always refused for automation). */
  readonly ownershipOf: (id: number) => ConversationOwnership
}

export interface GuardedTargetOptions {
  /** Action named in the diagnostic: automated mutation (default service paths) or cascade deletion re-check. */
  readonly action: 'mutation' | 'deletion' | 'reservation'
  /** Present when the guarded target is a derived conversation of the requested one (cascade deletion). */
  readonly requestedConversationId?: number
}

/** Boundary validation for guard payload (throws 400 synchronously): expectedOwnership strictly forbids 'human'. */
export function assertGuardShape(guard: GuardedMutationExpectation): void {
  if (typeof guard !== 'object' || guard === null) {
    throw new HelmxError('validation_error', 'guarded mutation requires a guard object', 400)
  }
  if (guard.expectedOwnership !== undefined && guard.expectedOwnership !== 'helmx') {
    throw new HelmxError(
      'validation_error',
      `expectedOwnership only allows 'helmx' (automation invariant forbids human): got ${String(guard.expectedOwnership)}`,
      400,
      { expectedOwnership: guard.expectedOwnership },
    )
  }
  assertValidExpectedStateSeq(guard.expectedStateSeq)
  if (guard.rejectIfPendingAsk !== undefined && typeof guard.rejectIfPendingAsk !== 'boolean') {
    throw new HelmxError(
      'validation_error',
      `rejectIfPendingAsk must be a boolean: got ${String(guard.rejectIfPendingAsk)}`,
      400,
      { rejectIfPendingAsk: guard.rejectIfPendingAsk },
    )
  }
}

/**
 * Synchronous guard re-check (zero awaits): verifies conversation existence, ownership (always rejects 'human'),
 * and optional CAS watermark. Callers guarantee zero event-loop yields between this check and the irreversible
 * SDK abort/submit call—in single-threaded JS, markOwnership cannot interleave, closing the human-ownership race window.
 *
 * - ownership: `human` is always refused; an explicit `expectedOwnership` must match the current owner (409 ownership_conflict);
 * - `expectedStateSeq`: the conversation must exist and not be tombstoned (404 not_found) and its authoritative
 *   `stateChangeSeq` must equal the probed value (409 state_seq_conflict).
 */
export function assertGuardedMutationTarget(
  host: GuardedMutationHost,
  id: number,
  guard: GuardedMutationExpectation,
  options: GuardedTargetOptions,
): void {
  const ownedBy = host.ownershipOf(id)
  if (ownedBy === 'human' || (guard.expectedOwnership !== undefined && ownedBy !== guard.expectedOwnership)) {
    const root = options.requestedConversationId ?? id
    const target = root === id ? 'it' : `derived conversation ${id}`
    const expected = guard.expectedOwnership !== undefined ? ` (expected ${guard.expectedOwnership})` : ''
    const message = options.action === 'reservation'
      ? `conversation ${root} cannot be deleted automatically: ${target} is currently owned by ${ownedBy}; refusing automated mutation (human-ownership invariant)`
      : `conversation ${id} is currently owned by ${ownedBy}${expected}; refusing automated ${options.action} (human-ownership invariant)`
    throw new HelmxError(
      'ownership_conflict', message,
      409,
      {
        conversationId: id,
        currentOwnership: ownedBy,
        ...(guard.expectedOwnership !== undefined ? { expectedOwnership: guard.expectedOwnership } : {}),
        ...(options.requestedConversationId !== undefined ? { requestedConversationId: options.requestedConversationId } : {}),
      },
    )
  }
  if (guard.expectedStateSeq !== undefined) {
    const meta = host.store.getConv(id)
    if (meta === undefined || host.store.isDeleted(id)) {
      throw new HelmxError('not_found', `conversation not found: ${id}`, 404, { conversationId: id })
    }
    assertCurrentWatermark(id, meta.stateChangeSeq, guard.expectedStateSeq, ' (stale probe snapshot; must not act on newer turn)')
  }
  if (guard.rejectIfPendingAsk === true && host.store.countAsksByConversation(id, 'pending') > 0) {
    throw new HelmxError(
      'ask_pending',
      `Cannot mutate conversation ${id} while an ask is pending`,
      409,
      { conversationId: id },
    )
  }
}
