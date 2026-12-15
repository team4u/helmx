import assert from 'node:assert/strict'
import { describe, it, test } from 'vitest'
import { CONVERSATION_STATUSES, HelmxError } from '@helmx/protocol'
import type { ConvMeta, HelmxStore } from '../src/runtime/store.js'
import { assertGuardedMutationTarget, assertGuardShape } from '../src/runtime/conversation-service/guarded-mutations.js'
import { normalizeConversationListFilter } from '../src/runtime/guards/index.js'

function makeHost(opts: { ownership: 'human' | 'helmx'; seq?: number; deleted?: boolean; pendingAsks?: number }) {
  const meta = { stateChangeSeq: opts.seq ?? 7 } as ConvMeta
  return {
    store: {
      getConv: () => (opts.seq === undefined ? undefined : meta),
      isDeleted: () => opts.deleted === true,
      countAsksByConversation: () => opts.pendingAsks ?? 0,
    } as unknown as HelmxStore,
    ownershipOf: () => opts.ownership,
  }
}

function capture(fn: () => void): HelmxError {
  try { fn() } catch (err) { assert.ok(err instanceof HelmxError); return err }
  throw new Error('expected throw')
}

test('assertGuardShape & assertGuardedMutationTarget: shape, human ownership, CAS watermark, deletion wording, and ask_pending', () => {
  // Shape validation
  for (const bad of [null, { expectedOwnership: 'human' }, { expectedStateSeq: -1 }, { rejectIfPendingAsk: 'yes' }]) {
    const err = capture(() => assertGuardShape(bad as never))
    assert.equal(err.status, 400)
    if (bad !== null) assert.equal(err.code, 'validation_error')
  }
  assert.doesNotThrow(() => assertGuardShape({}))
  assert.doesNotThrow(() => assertGuardShape({ expectedOwnership: 'helmx', expectedStateSeq: 0 }))

  // Human ownership always refused with unified wording
  const humanHost = makeHost({ ownership: 'human', seq: 7 })
  const plain = capture(() => assertGuardedMutationTarget(humanHost, 11, {}, { action: 'mutation' }))
  assert.ok(plain.code === 'ownership_conflict' && plain.status === 409)
  assert.equal(plain.message, 'conversation 11 is currently owned by human; refusing automated mutation (human-ownership invariant)')
  assert.deepEqual(plain.details, { conversationId: 11, currentOwnership: 'human' })

  const expected = capture(() => assertGuardedMutationTarget(humanHost, 11, { expectedOwnership: 'helmx' }, { action: 'mutation' }))
  assert.ok(expected.code === 'ownership_conflict' && expected.status === 409)
  assert.equal(expected.message, 'conversation 11 is currently owned by human (expected helmx); refusing automated mutation (human-ownership invariant)')
  assert.deepEqual(expected.details, { conversationId: 11, currentOwnership: 'human', expectedOwnership: 'helmx' })

  // expectedStateSeq: missing/tombstoned -> 404; stale -> 409; match -> ok
  const missing = capture(() => assertGuardedMutationTarget(makeHost({ ownership: 'helmx' }), 3, { expectedStateSeq: 1 }, { action: 'mutation' }))
  assert.ok(missing.code === 'not_found' && missing.status === 404)
  assert.deepEqual(missing.details, { conversationId: 3 })
  assert.equal(capture(() => assertGuardedMutationTarget(makeHost({ ownership: 'helmx', seq: 1, deleted: true }), 3, { expectedStateSeq: 1 }, { action: 'mutation' })).code, 'not_found')

  const stale = capture(() => assertGuardedMutationTarget(makeHost({ ownership: 'helmx', seq: 9 }), 3, { expectedStateSeq: 8 }, { action: 'mutation' }))
  assert.ok(stale.code === 'state_seq_conflict' && stale.status === 409)
  assert.equal(stale.message, 'conversation 3 authoritative watermark 9 does not match expected 8 (stale probe snapshot; must not act on newer turn)')
  assert.deepEqual(stale.details, { conversationId: 3, currentSeq: 9, expectedSeq: 8 })
  assert.doesNotThrow(() => assertGuardedMutationTarget(makeHost({ ownership: 'helmx', seq: 9 }), 3, { expectedOwnership: 'helmx', expectedStateSeq: 9 }, { action: 'mutation' }))

  // Deletion action wording, requestedConversationId, and optional CAS
  const derived = capture(() => assertGuardedMutationTarget(makeHost({ ownership: 'human', seq: 9 }), 12, { expectedOwnership: 'helmx' }, { action: 'deletion', requestedConversationId: 5 }))
  assert.ok(derived.code === 'ownership_conflict' && derived.status === 409)
  assert.equal(derived.message, 'conversation 12 is currently owned by human (expected helmx); refusing automated deletion (human-ownership invariant)')
  assert.deepEqual(derived.details, { conversationId: 12, currentOwnership: 'human', expectedOwnership: 'helmx', requestedConversationId: 5 })
  assert.doesNotThrow(() => assertGuardedMutationTarget(makeHost({ ownership: 'helmx', seq: 9 }), 12, { expectedOwnership: 'helmx' }, { action: 'deletion', requestedConversationId: 5 }))
  const root = capture(() => assertGuardedMutationTarget(makeHost({ ownership: 'helmx', seq: 9 }), 5, { expectedOwnership: 'helmx', expectedStateSeq: 4 }, { action: 'deletion' }))
  assert.ok(root.code === 'state_seq_conflict' && root.status === 409)
  assert.deepEqual(root.details, { conversationId: 5, currentSeq: 9, expectedSeq: 4 })

  // rejectIfPendingAsk
  const blocked = capture(() => assertGuardedMutationTarget(makeHost({ ownership: 'helmx', seq: 4, pendingAsks: 1 }), 8, { expectedOwnership: 'helmx', rejectIfPendingAsk: true }, { action: 'mutation' }))
  assert.ok(blocked.code === 'ask_pending' && blocked.status === 409)
  assert.deepEqual(blocked.details, { conversationId: 8 })
  assert.doesNotThrow(() => assertGuardedMutationTarget(makeHost({ ownership: 'helmx', seq: 4, pendingAsks: 0 }), 8, { expectedOwnership: 'helmx', rejectIfPendingAsk: true }, { action: 'mutation' }))
  assert.doesNotThrow(() => assertGuardedMutationTarget(makeHost({ ownership: 'helmx', seq: 4, pendingAsks: 2 }), 8, { expectedOwnership: 'helmx' }, { action: 'mutation' }))
})

describe('normalizeConversationListFilter', () => {
  it('accepts all protocol statuses and rejects unknown statuses & mutually exclusive combinations', () => {
    for (const status of CONVERSATION_STATUSES) assert.deepEqual(normalizeConversationListFilter({ status, all: true }), { status })
    assert.deepEqual(normalizeConversationListFilter({ status: 'idle' }), { status: 'idle', ownedBy: 'human', topLevelOnly: true })

    for (const bad of ['paused', 'Working', 'idle ', '']) {
      const err = capture(() => normalizeConversationListFilter({ status: bad }))
      assert.ok(err.code === 'validation_error' && err.status === 400 && err.message === `status must be ${CONVERSATION_STATUSES.join('|')}`)
    }
    for (const [input, expectedMsg] of [
      [{ all: true, parentConversationId: 1 }, 'all and parentConversationId are mutually exclusive: cannot specify both full listing and parent conversation filter'],
      [{ topLevelOnly: true, parentConversationId: 1 }, 'topLevelOnly and parentConversationId are mutually exclusive'],
      [{ topLevelOnly: true, all: true }, 'topLevelOnly and all are mutually exclusive'],
    ] as const) {
      const err = capture(() => normalizeConversationListFilter(input))
      assert.ok(err.code === 'validation_error' && err.status === 400 && err.message === expectedMsg)
    }
  })
})
