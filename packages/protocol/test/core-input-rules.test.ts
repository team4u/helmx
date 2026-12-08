import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  isValidForwardId,
  validateConversationListFilterInput,
  validateConversationPaginationInput,
  validateConversationRuntimeModelInput,
} from '../src/browser.js'

const fail = (message: string, code: string): never => {
  throw Object.assign(new Error(message), { code })
}

describe('shared core-input-rules (@helmx/protocol/browser)', () => {
  test('validateConversationListFilterInput enforces mutual exclusion and strips all=false', () => {
    assert.deepEqual(validateConversationListFilterInput({ all: false, ownedBy: 'helmx' }, fail), { ownedBy: 'helmx' })
    assert.throws(() => validateConversationListFilterInput({ all: true, parentConversationId: 1 }, fail), /mutually exclusive/)
    assert.throws(() => validateConversationListFilterInput({ topLevelOnly: true, parentConversationId: 1 }, fail), /mutually exclusive/)
    assert.throws(() => validateConversationListFilterInput({ topLevelOnly: true, all: true }, fail), /mutually exclusive/)
    assert.throws(() => validateConversationListFilterInput({ parentConversationId: 0 }, fail), /positive integer/)
  })

  test('validateConversationPaginationInput enforces limit/turns exclusivity and bounds', () => {
    assert.deepEqual(validateConversationPaginationInput({ limit: 50, view: 'compact' }, fail), { limit: 50, view: 'compact' })
    assert.throws(() => validateConversationPaginationInput({ limit: 10, turns: 5 }, fail), /mutually exclusive/)
    assert.throws(() => validateConversationPaginationInput({ limit: 501 }, fail), /1 and 500/)
    assert.throws(() => validateConversationPaginationInput({ turns: 51 }, fail), /1 and 50/)
  })

  test('validateConversationRuntimeModelInput enforces clear vs model exclusivity', () => {
    assert.deepEqual(validateConversationRuntimeModelInput({ clear: true }, fail), { clear: true })
    assert.deepEqual(
      validateConversationRuntimeModelInput({ model: ' openai/gpt-4.1 ', thinkingLevel: 'high', resetOnRunEnd: true }, fail),
      { model: 'openai/gpt-4.1', thinkingLevel: 'high', resetOnRunEnd: true },
    )
    assert.throws(() => validateConversationRuntimeModelInput({ clear: true, model: 'openai/gpt-4.1' }, fail), /cannot be combined/)
    assert.throws(() => validateConversationRuntimeModelInput({ clear: false }, fail), /only accepts true/)
    assert.throws(() => validateConversationRuntimeModelInput({}, fail), /required/)
  })

  test('isValidForwardId matches strict fwd-<uuid> contract', () => {
    assert.equal(isValidForwardId('fwd-12345678-1234-1234-1234-1234567890ab'), true)
    assert.equal(isValidForwardId('fwd-bad'), false)
    assert.equal(isValidForwardId(42), false)
  })
})
