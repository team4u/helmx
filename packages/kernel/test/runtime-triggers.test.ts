/**
 * RuntimeTriggerDispatcher default target resolution, TOCTOU retry, single-flight creation, and defang redaction.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { HelmxError, type ExternalTriggerEnvelope } from '@helmx/protocol'
import { RuntimeTriggerDispatcher } from '../src/runtime/runtime-triggers.js'
import { assertRejectsCode, deferred, makeConversationSummary } from './helpers.js'

function makeDispatcher(options: {
  initial?: number
  create: () => Promise<number>
  lookup?: (id: number) => number
  expire?: (id: number) => boolean
  removeExpired?: boolean
  redact?: (text: string) => string
}) {
  const calls: Array<{ id: number; origin?: string; whenBusy?: string }> = []
  const prompts: string[] = []
  const submitted: number[] = []
  const target = (id: number, updatedAt = 1) => makeConversationSummary({ id, profileId: 'assistant', updatedAt })
  let current = options.initial === undefined ? undefined : target(options.initial)
  let creations = 0
  const dispatcher = new RuntimeTriggerDispatcher({
    store: { listConvs: () => current ? [current] : [] } as never,
    getConversation: (id) => target(options.lookup?.(id) ?? id),
    getConversationOwnership: () => 'human',
    async createConversation() {
      creations += 1
      current = target(await options.create(), 2)
      return current
    },
    async submitInput(id, text, opts) {
      calls.push({ id, origin: opts?.origin, whenBusy: opts?.whenBusy })
      prompts.push(text)
      if (options.expire?.(id)) {
        if (options.removeExpired) current = undefined
        throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
      }
      submitted.push(id)
    },
    redact: options.redact,
  })
  return { dispatcher, calls, submitted, prompts, get creations() { return creations } }
}

const envelope = (over: Partial<ExternalTriggerEnvelope> = {}): ExternalTriggerEnvelope => ({
  id: 'cron:j1:1',
  source: 'cron:j1',
  text: 'payload',
  createdAt: 1,
  ...over,
})

test('default target TOCTOU: target deleted between resolve and submit triggers single re-resolve and delivers to new target', async () => {
  const env = makeDispatcher({
    initial: 5,
    lookup(id) {
      if (id !== 9) throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
      return 9
    },
    create: async () => 9,
    expire: (id) => id === 5,
    removeExpired: true,
  })
  const { dispatcher, calls, submitted } = env
  await dispatcher.dispatchTrigger(envelope())
  assert.deepEqual(submitted, [9])
  assert.equal(env.creations, 1)
  assert.deepEqual(calls, [
    { id: 5, origin: 'trigger', whenBusy: 'steer' },
    { id: 9, origin: 'trigger', whenBusy: 'steer' },
  ])
})

test('default target still fails after re-resolve: rethrows not_found without unbounded retries', async () => {
  const { dispatcher } = makeDispatcher({ lookup: () => 9, create: async () => 9, expire: () => true, removeExpired: true })
  await assertRejectsCode(() => dispatcher.dispatchTrigger(envelope()), 'not_found')
})

test('explicit target expired by submit time: rethrows not_found without masking via default re-routing', async () => {
  const submitted: number[] = []
  const { dispatcher, calls } = makeDispatcher({
    initial: 5,
    lookup: () => 5,
    create: async () => {
      throw new HelmxError('unsupported', 'explicit target path must not create a new conversation', 501)
    },
    expire(id) {
      submitted.push(id)
      return true
    },
  })
  await assertRejectsCode(() => dispatcher.dispatchTrigger(envelope({ targetConversationId: 5 })), 'not_found')
  assert.deepEqual(submitted, [5])
  assert.deepEqual(calls, [{ id: 5, origin: 'trigger', whenBusy: 'steer' }])
})

test('no existing default target: concurrent triggers coalesce into single on-demand creation (single-flight)', async () => {
  const gate = deferred<void>()
  const env = makeDispatcher({ create: async () => {
    await gate.promise
    return 11
  } })
  const { dispatcher, calls } = env
  const a = dispatcher.dispatchTrigger(envelope({ id: 'a' }))
  const b = dispatcher.dispatchTrigger(envelope({ id: 'b' }))
  await new Promise<void>((r) => setImmediate(r))
  assert.equal(env.creations, 1)
  gate.resolve()
  await Promise.all([a, b])
  assert.equal(env.creations, 1)
  assert.deepEqual(calls, [
    { id: 11, origin: 'trigger', whenBusy: 'steer' },
    { id: 11, origin: 'trigger', whenBusy: 'steer' },
  ])
})

test('defang redacts registered secrets BEFORE XML-escaping so angle brackets/quotes cannot bypass stash matching', async () => {
  const secret = 'sk-<xml>&"secret'
  const { dispatcher, prompts } = makeDispatcher({
    initial: 5,
    create: async () => 5,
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
