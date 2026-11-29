/**
 * `normalizeConversationListFilter` (kernel conversation guards): the list-filter boundary shared by
 * HTTP `GET /api/conversations` and `core:conversations.list`. `status` is the protocol's
 * `CONVERSATION_STATUSES` enum — every member passes through as a typed filter, anything else is a
 * 400 `validation_error` naming the enum — and it composes with the low-noise defaults unchanged.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { CONVERSATION_STATUSES, HelmxError } from '@helmx/protocol'
import { normalizeConversationListFilter } from '../src/runtime/guards/index.js'

describe('normalizeConversationListFilter', () => {
  it('passes every protocol conversation status through as a typed filter', { timeout: 60_000 }, () => {
    for (const status of CONVERSATION_STATUSES) {
      assert.deepEqual(normalizeConversationListFilter({ status, all: true }), { status })
    }
    assert.deepEqual(normalizeConversationListFilter({ status: 'idle' }), { status: 'idle', ownedBy: 'human', topLevelOnly: true })
  })

  it('rejects unknown or empty statuses with 400 validation_error naming the enum', { timeout: 60_000 }, () => {
    for (const bad of ['paused', 'Working', 'idle ', '']) {
      assert.throws(
        () => normalizeConversationListFilter({ status: bad }),
        (err: unknown) =>
          err instanceof HelmxError &&
          err.code === 'validation_error' &&
          err.status === 400 &&
          err.message === `status must be ${CONVERSATION_STATUSES.join('|')}`,
        `status=${JSON.stringify(bad)}`,
      )
    }
  })
})
