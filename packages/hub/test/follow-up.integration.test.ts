import assert from 'node:assert/strict'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { deferred } from '@helmx/test-kit'
import { test } from 'vitest'
import { messageTextsOf, openHubTestEnv, runTurn } from './helpers/hub-test-env.js'

const PLUGIN = 'builtin:follow-up'
const ROUTE = '/api/actions/builtin%3Afollow-up/generate?intent=query'

test('builtin follow-up uses the dialogue anchor and forwards HTTP cancellation to the dedicated model', async () => {
  const env = await openHubTestEnv({ transport: 'http', prefix: 'helmx-follow-up-http-', fauxOptions: { models: [{ id: 'faux-1' }, { id: 'fast' }] } })
  const { kernel, faux } = env
  const held = deferred<ReturnType<typeof fauxAssistantMessage>>()
  try {
    const { id } = await kernel.conversations.createConversation({ title: 'Follow-up integration' })
    const anchor = async () => {
      const detail = await kernel.conversations.getConversationDetail(id, { view: 'dialogue', turns: 3 })
      const entry = detail.entries.findLast(e => e.kind === 'pi.assistant')
      assert.ok(entry)
      return { conversationId: id, input: { conversationId: id, entryId: entry.id, completionSeq: detail.completionSeq } }
    }
    const generate = async (signal?: AbortSignal) => env.call('POST', ROUTE, await anchor(), { signal })
    await runTurn(env, id, 'Historical question before clear', [() => fauxAssistantMessage('Historical answer before clear')])
    assert.deepEqual((await generate()).body, { suggestions: [] })
    await kernel.conversations.resetConversation(id)
    await runTurn(env, id, 'How does the reconnect loop back off?', [() => fauxAssistantMessage('Each retry doubles the delay up to a fixed ceiling.')])
    await kernel.plugins.setConfig(PLUGIN, { enabled: true, model: 'faux/missing' })
    const missingModel = await generate()
    assert.equal(missingModel.status, 502, missingModel.raw)
    assert.match(missingModel.raw, /model_not_found/)
    await kernel.plugins.setConfig(PLUGIN, { enabled: true, model: 'faux/fast' })
    const promptLog: string[] = []
    const suggestion = 'How does that ceiling affect recovery after a short outage?'
    faux.setResponses([(context, _options, _state, model) => {
      assert.equal(model.id, 'fast')
      promptLog.push(messageTextsOf(context.messages).join('\n'))
      return fauxAssistantMessage(JSON.stringify([suggestion]))
    }])
    const result = await generate()
    assert.equal(result.status, 200, result.raw)
    assert.deepEqual(result.body, { suggestions: [suggestion] })
    assert.equal(promptLog.length, 1)
    assert.match(promptLog[0]!, /doubles the delay/)
    assert.doesNotMatch(promptLog[0]!, /Historical|attachment|available_actions/)
    assert.deepEqual((await generate()).body, result.body)
    assert.equal(promptLog.length, 1)

    await runTurn(env, id, 'What about retry jitter?', [() => fauxAssistantMessage('Jitter spreads retries over a time window.')])
    const providerStarted = deferred<AbortSignal>()
    faux.setResponses([(_context, options) => {
      assert.ok(options?.signal)
      providerStarted.resolve(options.signal)
      return held.promise
    }])
    const caller = new AbortController()
    const pending = generate(caller.signal)
    const providerSignal = await providerStarted.promise
    const providerCancelled = deferred<void>()
    providerSignal.addEventListener('abort', () => providerCancelled.resolve(), { once: true })
    const disconnected = assert.rejects(pending, { name: 'AbortError' })
    caller.abort()
    await Promise.all([disconnected, providerCancelled.promise])
    assert.notEqual(providerSignal.reason?.code, 'follow_up_timeout')
  } finally {
    held.resolve(fauxAssistantMessage('[]'))
    await env.close()
  }
})
