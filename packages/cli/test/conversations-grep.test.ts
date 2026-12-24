import assert from 'node:assert/strict'
import type { ConversationGrepResponse } from '@helmx/protocol'
import { test } from 'vitest'
import { assertMatches, openMockHubCli } from './helpers/cli-harness.js'

test('CLI grep sends the multi-conversation POST contract and prints tool evidence', async (t) => {
  const response = {
    hits: [{ conversationId: 7, entryId: 15, kind: 'pi.tool-result', role: 'tool', toolName: 'read', phase: 'result', toolCallId: 'read-1', isError: true, errorCode: 'not_found', durationMs: 12, summary: 'Missing file' }],
    hasMore: true, nextCursor: 'next', scannedEntries: 12,
  } satisfies ConversationGrepResponse
  const { ok, json, lastHit } = await openMockHubCli(t, {
    'POST /api/conversations/grep': (body) => ({
      body: (body as { cursor?: string }).cursor === 'next'
        ? { hits: [], hasMore: true, scannedEntries: 2000, nextCursor: 'remaining' }
        : response,
    }),
  })
  const args = ['conversations', 'grep', '7', '9', '--roles', '["tool"]', '--tool-name', 'read', '--tool-phase', 'result', '--tool-call-id', 'read-1', '--is-error', '--after-reset-only', '--limit', '5']
  assert.deepEqual(await json(args), response)
  assert.deepEqual(lastHit()?.body, { conversationIds: [7, 9], roles: ['tool'], toolName: 'read', toolPhase: 'result', toolCallId: 'read-1', isError: true, afterResetOnly: true, limit: 5 })
  assertMatches((await ok(args)).out, ['#7 entry:15 [tool read result read-1] error (not_found) 12ms', '  Missing file', 'more: --cursor next'])
  assertMatches((await ok([...args, '--cursor', 'next'])).out, ['no matches on this page', 'more: --cursor remaining'])
})

test('CLI grep accepts --current and validates query arguments before sending them', async (t) => {
  const { json, fail, lastHit, hits } = await openMockHubCli(t, {
    'POST /api/conversations/grep': () => ({ body: { hits: [], hasMore: false, scannedEntries: 4 } }),
  })
  const current = { extraEnv: { HELMX_CONVERSATION_ID: '9' } }
  await json(['conversations', 'grep', '--current', '--pattern', 'needle'], current)
  assert.deepEqual(lastHit()?.body, { conversationIds: [9], pattern: 'needle', afterResetOnly: true })
  await json(['conversations', 'grep', '--current', '--pattern', 'needle', '--after-reset-only=false'], current)
  assert.deepEqual(lastHit()?.body, { conversationIds: [9], pattern: 'needle', afterResetOnly: false })
  const before = hits.length
  await fail(['conversations', 'grep', '9'], 'invalid_flag_value')
  await fail(['conversations', 'grep', '9', '--current', '--pattern', 'needle'], 'conflicting_flags', current)
  await fail(['conversations', 'grep', '9', '--tool-name', 'read', '--limit', '101'], 'invalid_flag_value')
  assert.equal(hits.length, before)
})
