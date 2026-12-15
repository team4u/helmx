import { describe, it } from 'vitest'
import assert from 'node:assert/strict'
import { matchesConversationScope, type ConversationScope, type ConversationScopeTarget } from '../src/index.js'

const conv = (over: Partial<ConversationScopeTarget> = {}): ConversationScopeTarget => ({
  id: 1, profileId: 'assistant', tags: ['alpha'], ...over,
})

describe('matchesConversationScope', () => {
  it('enforces unrestricted, OR-within-field, AND-across-fields, empty-array, ownedBy, topLevelOnly, and standby rules', () => {
    const worker = conv({ id: 7, profileId: 'worker', tags: ['router', 'watchdog'] })
    const router = conv({ id: 3, profileId: 'worker', tags: ['router'] })
    const audit = conv({ id: 5, profileId: 'audit', tags: [] })
    const standby: ConversationScopeTarget = { profileId: 'assistant', tags: [], ownedBy: 'human', model: 'openai/gpt-5' }

    const cases: Array<[ConversationScope | undefined, ConversationScopeTarget, boolean]> = [
      [undefined, conv(), true], [{}, conv(), true],
      [{ conversationIds: [7, 8] }, worker, true], [{ conversationIds: [9] }, worker, false],
      [{ profileIds: ['worker', 'audit'] }, worker, true], [{ tags: ['watchdog', 'other'] }, worker, true], [{ tags: ['other'] }, worker, false],
      [{ conversationIds: [3], profileIds: ['worker'], tags: ['router'] }, router, true],
      [{ conversationIds: [3], profileIds: ['audit'], tags: ['router'] }, router, false],
      [{ conversationIds: [4], profileIds: ['worker'], tags: ['router'] }, router, false],
      [{ conversationIds: [5] }, audit, true], [{ profileIds: ['audit'] }, audit, true], [{ conversationIds: [5], profileIds: ['audit'] }, audit, true],
      [{ conversationIds: [] }, conv(), false], [{ tags: [] }, conv(), false], [{ profileIds: [] }, conv(), false],
      [{ ownedBy: 'human' }, conv(), true], [{ ownedBy: 'human' }, conv({ ownedBy: 'human' }), true], [{ ownedBy: 'human' }, conv({ ownedBy: 'helmx' }), false],
      [{ ownedBy: 'helmx' }, conv(), false], [{ ownedBy: 'helmx' }, conv({ ownedBy: 'human' }), false], [{ ownedBy: 'helmx' }, conv({ ownedBy: 'helmx' }), true],
      [{ topLevelOnly: true }, conv(), true], [{ topLevelOnly: true }, conv({ parentConversationId: 1 }), false],
      [{ topLevelOnly: false }, conv(), true], [{ topLevelOnly: false }, conv({ parentConversationId: 1 }), true],
      [{ topLevelOnly: true, ownedBy: 'human', profileIds: ['assistant'], modelProviders: ['openai'] }, standby, true],
      [{ conversationIds: [1] }, standby, false], [{ tags: ['worker'] }, standby, false],
    ]
    for (const [scope, target, expected] of cases) assert.equal(matchesConversationScope(scope, target), expected)
  })
})
