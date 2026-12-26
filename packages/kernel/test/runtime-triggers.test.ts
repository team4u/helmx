import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import { HelmxError, type ExternalTriggerEnvelope } from '@helmx/protocol'
import { RuntimeTriggerDispatcher } from '../src/runtime/runtime-triggers.js'
import { assertRejectsCode } from './helpers.js'

const event: ExternalTriggerEnvelope = {
  id: 'cron:j1:1', source: 'cron:j1', text: 'payload', createdAt: 1, targetConversationId: 5,
}

test('missing and invalid targets fail before submission', async () => {
  const submitInput = vi.fn(async () => {})
  const dispatcher = new RuntimeTriggerDispatcher({ submitInput })
  // @ts-expect-error Third-party JavaScript callers can omit the required destination.
  await assertRejectsCode(() => dispatcher.dispatchTrigger({ id: 'e', source: 's', text: 'x', createdAt: 1 }), 'validation_error', 400)
  for (const targetConversationId of [undefined, null, '5', 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await assertRejectsCode(() => dispatcher.dispatchTrigger({ ...event, targetConversationId } as ExternalTriggerEnvelope), 'validation_error', 400)
  }
  for (const replyToConversationId of [null, '5', 0, -1, event.targetConversationId, Number.MAX_SAFE_INTEGER + 1]) {
    await assertRejectsCode(() => dispatcher.dispatchTrigger({ ...event, replyToConversationId } as ExternalTriggerEnvelope), 'validation_error', 400)
  }
  assert.equal(submitInput.mock.calls.length, 0)
})

test('a target lost during submission fails once with the original error', async () => {
  const missing = new HelmxError('not_found', 'conversation not found: 5', 404)
  const submitInput = vi.fn(async () => { throw missing })
  const dispatcher = new RuntimeTriggerDispatcher({ submitInput })
  await assert.rejects(dispatcher.dispatchTrigger({ ...event, requestId: 'req-1' }), err => err === missing)
  assert.deepEqual(submitInput.mock.calls, [[5, '<external_event id="cron:j1:1" source="cron:j1" untrusted="true">\npayload\n</external_event>', {
    origin: 'trigger', whenBusy: 'steer', requestId: 'req-1',
  }]])
})

test('defang redacts registered secrets BEFORE XML-escaping so angle brackets/quotes cannot bypass stash matching', async () => {
  const secret = 'sk-<xml>&"secret'
  const prompts: string[] = []
  const dispatcher = new RuntimeTriggerDispatcher({
    submitInput: async (_id, text) => { prompts.push(text) },
    redact: (text) => text.replaceAll(secret, '[REDACTED]'),
  })
  await dispatcher.dispatchTrigger(
    { ...event, id: `id-${secret}`, source: `src-${secret}`, text: `body ${secret} & <tag>` },
  )
  assert.equal(prompts.length, 1)
  assert.ok(prompts[0]!.includes('id-[REDACTED]'))
  assert.ok(prompts[0]!.includes('source="src-[REDACTED]"'))
  assert.ok(prompts[0]!.includes('body [REDACTED] &amp; &lt;tag&gt;'))
  assert.equal(prompts[0]!.includes('sk-'), false)
})
