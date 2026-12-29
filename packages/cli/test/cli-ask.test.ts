/**
 * Unit tests for `helmx ask`: create + ?wait=1, piped stdin merge, empty/positional validation,
 * creation/turn/delete failures, --delete-on-success, strict wait response validation, and --timeout.
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import type { ConversationInputResult } from '@helmx/protocol'
import type { StdinSource } from '../src/options.js'
import { assertMatches, openMockHubCli, pipedStdin } from './helpers/cli-harness.js'

const ttyStdin = (): StdinSource => ({ isTTY: true, readAll: () => Promise.reject(new Error('must not read stdin when stdin is a TTY')) })
const waitResult = (answer: string, conversationId = 9): ConversationInputResult => ({
  status: 'completed', conversationId, submissionId: 1, entryId: 2, text: answer,
})
const createdSummary = (id = 9) => ({ id, title: 't', profileId: 'default', tags: [] })

test('ask: basic flow, piped stdin merge, local validation, creation/turn/delete errors, and --delete-on-success', async (t) => {
  let createMode: 'ok' | 'fail' = 'ok'
  let waitMode: 'ok' | 'turn_failed' = 'ok'
  let failDelete = false
  const { hub, ok, json, fail, lastHit } = await openMockHubCli(t, {
    'POST /api/conversations': () =>
      createMode === 'fail'
        ? { status: 400, body: { error: { code: 'validation_error', message: 'cwd must be an absolute path' } } }
        : { status: 201, body: createdSummary(9) },
    'POST /api/conversations/9/input?wait=1': () =>
      waitMode === 'turn_failed'
        ? { status: 502, body: { error: { code: 'turn_failed', message: 'conversation 9 did not receive an answer on this turn (provider_error: quota)', details: { conversationId: 9, reason: 'provider_error' } } } }
        : { body: waitResult('answer body text', 9) },
    'DELETE /api/conversations/9': () =>
      failDelete
        ? { status: 409, body: { error: { code: 'conversation_managed_by_plugin', message: 'managed' } } }
        : { status: 204 },
  }, { defaultRunOptions: { stdin: ttyStdin() } })

  // Basic flow (--json & human & --help)
  assert.deepEqual(
    await json(['ask', '你好', '--profile', 'dev', '--cwd', '/tmp/x', '--model', 'openai/gpt', '--title', 'T', '--tags', 'a,b']),
    { conversationId: 9, submissionId: 1, entryId: 2, answer: 'answer body text', deleted: false },
  )
  assert.deepEqual(hub.hits[0]?.body, { title: 'T', profileId: 'dev', cwd: '/tmp/x', model: 'openai/gpt', tags: ['a', 'b'] })
  assert.deepEqual(hub.hits[1]?.body, { text: '你好', whenBusy: 'reject' })
  assert.equal((await ok(['ask', '你好'])).out, 'answer body text\n')
  assert.ok((await ok(['ask', '--help'])).out.includes('One-shot Q&A'))
  assert.equal(hub.hits.length, 4)
  await ok(['ask', 'question', '--project', 'docs', '--workspace', 'manual'])
  assert.deepEqual(hub.hits.at(-2)?.body, { scope: { pluginId: 'builtin:projects', id: 'docs' }, workspaceId: 'manual' })
  assert.deepEqual(lastHit()?.body, { text: 'question', whenBusy: 'reject', meta: { 'builtin:projects': { scopeId: 'docs' } } })

  // Piped stdin merge & standalone stdin
  await ok(['ask', 'explain this content'], { stdin: pipedStdin('file content') })
  assert.deepEqual(lastHit()?.body, { text: 'explain this content\n\nfile content', whenBusy: 'reject' })
  await ok(['ask'], { stdin: pipedStdin('only stdin') })
  assert.deepEqual(lastHit()?.body, { text: 'only stdin', whenBusy: 'reject' })

  // Empty input & extra positional reject before hitting Hub
  const hitsBefore = hub.hits.length
  for (const [argv, stdin, code] of [
    [['ask'], ttyStdin(), 'empty_input'],
    [['ask'], pipedStdin(''), 'empty_input'],
    [['ask', '   '], pipedStdin(' \n '), 'empty_input'],
    [['ask', 'a', 'b'], ttyStdin(), 'unexpected_positional'],
  ] as const) await fail(argv, code, { stdin })
  assert.equal(hub.hits.length, hitsBefore)

  // Creation failure
  createMode = 'fail'
  const { res: createFailRes, err: createErr } = await fail(['ask', 'hi', '--cwd', 'relative/path'], 'validation_error')
  assert.equal(createErr.message, 'cwd must be an absolute path')
  assert.equal(createFailRes.out, '')

  // Generation failure keeps conversation & exposes details.conversationId
  createMode = 'ok'
  waitMode = 'turn_failed'
  const { res: turnRes, err: turnErr } = await fail<{ conversationId: number; reason: string }>(['ask', 'hi'], 'turn_failed')
  assertMatches(turnErr.message, ['provider_error', '#9', 'helmx conversations get 9'])
  assert.deepEqual([turnErr.details?.conversationId, turnErr.details?.reason, turnRes.out], [9, 'provider_error', ''])

  // --delete-on-success succeeds, and surfaces delete failure explicitly
  waitMode = 'ok'
  assert.equal((await json<{ deleted: boolean }>(['ask', 'hi', '--delete-on-success'])).deleted, true)
  assert.ok(hub.hits.some((h) => h.method === 'DELETE' && h.path === '/api/conversations/9'))

  failDelete = true
  const { res: delFailRes, err: delErr } = await fail<{ conversationId: number }>(['ask', 'hi', '--delete-on-success'], 'conversation_managed_by_plugin')
  assertMatches(delErr.message, ['answer received', '#9'])
  assert.deepEqual([delErr.details?.conversationId, delFailRes.out], [9, ''])
})

test('ask: strict wait response validation and --timeout handling', async (t) => {
  let waitBody: unknown = {}
  let delayMs = 0
  const { hub, ok, json, fail } = await openMockHubCli(t, {
    'POST /api/conversations': () => ({ status: 201, body: createdSummary(9) }),
    'POST /api/conversations/9/input?wait=1': async (_b, _req, res) => {
      if (delayMs > 0) {
        await new Promise<void>((resolve) => {
          const tm = setTimeout(resolve, delayMs)
          res.on('close', () => { clearTimeout(tm); resolve() })
        })
      }
      return { body: waitBody }
    },
    'DELETE /api/conversations/9': () => ({ status: 204 }),
  }, { defaultRunOptions: { stdin: ttyStdin() } })

  for (const body of [
    {}, null,
    { ...waitResult('answer'), conversationId: 8 },
    { ...waitResult('answer'), submissionId: '' },
    { ...waitResult('answer'), text: 42 },
    { conversationId: 9, submissionId: 'sub-1', text: 'answer' },
    { ...waitResult('answer'), entryId: 0 },
    { ...waitResult('answer'), entryId: 'e1' },
  ]) {
    waitBody = body
    const { res, err } = await fail<{ conversationId: number }>(['ask', 'hi', '--delete-on-success'], 'invalid_response')
    assertMatches(err.message, ['#9', 'helmx conversations get 9'])
    assert.deepEqual([err.details?.conversationId, res.out], [9, ''])
    assert.ok(!hub.hits.some((h) => h.method === 'DELETE'))
  }

  // Empty text is valid
  waitBody = waitResult('')
  assert.deepEqual(
    await json(['ask', 'hi', '--delete-on-success']),
    { conversationId: 9, submissionId: 1, entryId: 2, answer: '', deleted: true },
  )
  assert.ok(hub.hits.some((h) => h.method === 'DELETE' && h.path === '/api/conversations/9'))
  assert.equal((await ok(['ask', 'hi'])).out, '')

  // --timeout validation & timeout error
  const hitsBefore = hub.hits.length
  await fail(['ask', 'hi', '--timeout', '0'], 'invalid_flag_value')
  await fail(['ask', 'hi', '--timeout', '-5'], 'invalid_flag_value')
  assert.equal(hub.hits.length, hitsBefore)

  delayMs = 400
  const { res: timedRes, err: timedErr } = await fail<{ conversationId: number }>(['ask', 'hi', '--timeout', '80'], 'timeout')
  assertMatches(timedErr.message, ['#9', 'helmx conversations get 9'])
  assert.deepEqual([timedErr.details?.conversationId, timedRes.out], [9, ''])
})

test('asks answer sends typed parameters and reports a superseded approval as a conflict', async (t) => {
  let superseded = false
  const { json, lastHit, fail } = await openMockHubCli(t, {
    'POST /api/asks/ask-typed/answer': () => superseded
      ? { status: 409, body: { error: { code: 'ask_state_conflict', message: 'The AskDoc was superseded.', details: { status: 'superseded' } } } }
      : { body: { ok: true } },
  })
  const answers = { count: 4, enabled: false, items: [{ target: null }] }
  assert.deepEqual(await json(['asks', 'answer', 'ask-typed', '--decision', 'confirm', '--answers', JSON.stringify(answers), '--expected-state-seq', '12']), { ok: true })
  assert.deepEqual(lastHit()?.body, { decision: 'confirm', answers, expectedStateSeq: 12 })
  await fail(['asks', 'answer', 'ask-typed', '--answers', '[1]'], 'invalid_flag_value')
  superseded = true
  const { res, err } = await fail(['asks', 'answer', 'ask-typed', '--answers', '{}'], 'ask_state_conflict')
  assert.equal(res.out, '')
  assert.deepEqual(err.details, { status: 'superseded' })
})
