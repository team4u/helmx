/**
 * RuntimeTriggerDispatcher default target resolution, TOCTOU retry, single-flight creation, and defang redaction.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { HelmxError, type ExternalTriggerEnvelope } from '@helmx/protocol'
import { RuntimeTriggerDispatcher } from '../src/runtime/runtime-triggers.js'
import { assertRejectsCode, deferred } from './helpers.js'

interface ConvMeta {
  id: number
  profileId: string
  parentConversationId?: number
  updatedAt: number
}

function makeDispatcher(over: {
  listConvs(): ConvMeta[]
  getConversation(id: number): { id: number }
  createConversation(init: { title?: string; profileId?: string }): Promise<{ id: number }>
  submitInput(id: number, text: string): Promise<void>
  redact?: (text: string) => string
}) {
  const calls: Array<{ id: number; origin?: string; whenBusy?: string }> = []
  const dispatcher = new RuntimeTriggerDispatcher({
    store: { listConvs: over.listConvs } as never,
    getConversation: over.getConversation as never,
    getConversationOwnership: () => 'human' as const,
    createConversation: over.createConversation as never,
    submitInput: (async (id: number, text: string, opts?: { origin?: string; whenBusy?: string }) => {
      calls.push({ id, origin: opts?.origin, whenBusy: opts?.whenBusy })
      return over.submitInput(id, text)
    }) as never,
    ...(over.redact ? { redact: over.redact } : {}),
  })
  return { dispatcher, calls }
}

const envelope = (over: Partial<ExternalTriggerEnvelope> = {}): ExternalTriggerEnvelope => ({
  id: 'cron:j1:1',
  source: 'cron:j1',
  text: 'payload',
  createdAt: 1,
  ...over,
})

test('default target TOCTOU: target deleted between resolve and submit triggers single re-resolve and delivers to new target', async () => {
  let convs: ConvMeta[] = [{ id: 5, profileId: 'assistant', updatedAt: 1 }]
  const submitted: number[] = []
  let created = 0
  const { dispatcher, calls } = makeDispatcher({
    listConvs: () => convs,
    getConversation: (id) => {
      if (id !== 9) throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
      return { id: 9 }
    },
    createConversation: async () => {
      created += 1
      convs = [{ id: 9, profileId: 'assistant', updatedAt: 2 }]
      return { id: 9 }
    },
    submitInput: async (id) => {
      if (id === 5) {
        convs = []
        throw new HelmxError('not_found', 'conversation not found: 5', 404)
      }
      submitted.push(id)
    },
  })
  await dispatcher.dispatchTrigger(envelope())
  assert.deepEqual(submitted, [9])
  assert.equal(created, 1)
  assert.deepEqual(calls, [
    { id: 5, origin: 'trigger', whenBusy: 'steer' },
    { id: 9, origin: 'trigger', whenBusy: 'steer' },
  ])
})

test('default target still fails after re-resolve: rethrows not_found without unbounded retries', async () => {
  let convs: ConvMeta[] = []
  const { dispatcher } = makeDispatcher({
    listConvs: () => convs,
    getConversation: () => ({ id: 9 }),
    createConversation: async () => {
      convs = [{ id: 9, profileId: 'assistant', updatedAt: 2 }]
      return { id: 9 }
    },
    submitInput: async () => {
      convs = []
      throw new HelmxError('not_found', 'conversation not found: 9', 404)
    },
  })
  await assertRejectsCode(() => dispatcher.dispatchTrigger(envelope()), 'not_found')
})

test('explicit target expired by submit time: rethrows not_found without masking via default re-routing', async () => {
  const submitted: number[] = []
  const { dispatcher, calls } = makeDispatcher({
    listConvs: () => [{ id: 5, profileId: 'assistant', updatedAt: 1 }],
    getConversation: () => ({ id: 5 }),
    createConversation: async () => {
      throw new HelmxError('unsupported', 'explicit target path must not create a new conversation', 501)
    },
    submitInput: async (id) => {
      submitted.push(id)
      throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
    },
  })
  await assertRejectsCode(() => dispatcher.dispatchTrigger(envelope({ targetConversationId: 5 })), 'not_found')
  assert.deepEqual(submitted, [5])
  assert.deepEqual(calls, [{ id: 5, origin: 'trigger', whenBusy: 'steer' }])
})

test('no existing default target: concurrent triggers coalesce into single on-demand creation (single-flight)', async () => {
  let convs: ConvMeta[] = []
  let creations = 0
  const gate = deferred<void>()
  const { dispatcher, calls } = makeDispatcher({
    listConvs: () => convs,
    getConversation: (id) => ({ id }),
    createConversation: async () => {
      creations += 1
      await gate.promise
      convs = [{ id: 11, profileId: 'assistant', updatedAt: 2 }]
      return { id: 11 }
    },
    submitInput: async () => {},
  })
  const a = dispatcher.dispatchTrigger(envelope({ id: 'a' }))
  const b = dispatcher.dispatchTrigger(envelope({ id: 'b' }))
  await new Promise<void>((r) => setImmediate(r))
  assert.equal(creations, 1)
  gate.resolve()
  await Promise.all([a, b])
  assert.equal(creations, 1)
  assert.deepEqual(calls, [
    { id: 11, origin: 'trigger', whenBusy: 'steer' },
    { id: 11, origin: 'trigger', whenBusy: 'steer' },
  ])
})

test('defang redacts registered secrets BEFORE XML-escaping so angle brackets/quotes cannot bypass stash matching', async () => {
  const secret = 'sk-<xml>&"secret'
  const prompts: string[] = []
  const { dispatcher } = makeDispatcher({
    listConvs: () => [{ id: 5, profileId: 'assistant', updatedAt: 1 }],
    getConversation: (id) => ({ id }),
    createConversation: async () => ({ id: 5 }),
    submitInput: async (_id, text) => { prompts.push(text) },
    redact: (text) => text.replaceAll(secret, '[REDACTED]'),
  })
  await dispatcher.dispatchTrigger(
    envelope({ id: `id-${secret}`, source: `src-${secret}`, text: `body ${secret} & <tag>`, targetConversationId: 5 }),
  )
  assert.equal(prompts.length, 1)
  assert.ok(prompts[0]!.includes('id-[REDACTED]'))
  assert.ok(prompts[0]!.includes('source="src-[REDACTED]"'))
  assert.ok(prompts[0]!.includes('body [REDACTED] &amp; &lt;tag&gt;'))
  assert.equal(prompts[0]!.includes('sk-'), false)
})
