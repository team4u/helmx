import assert from 'node:assert/strict'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { createFollowUpPlugin } from '@helmx/plugins/follow-up'
import { createMemoryPlugin } from '@helmx/plugins/memory'
import { createProjectsPlugin } from '@helmx/plugins/projects'
import type { ModelThinkingLevel } from '@helmx/protocol'
import { deferred } from '@helmx/test-kit'
import { test } from 'vitest'
import { messageTextsOf, openHubTestEnv, runTurn } from './helpers/hub-test-env.js'

const PLUGIN = 'builtin:follow-up'
const ROUTE = '/api/actions/builtin%3Afollow-up/generate?intent=query'

test('builtin follow-up uses the dialogue anchor and forwards HTTP cancellation to the dedicated model', async () => {
  const env = await openHubTestEnv({ transport: 'http', builtinFactories: [createFollowUpPlugin], prefix: 'helmx-follow-up-http-', fauxOptions: { models: [{ id: 'faux-1' }, { id: 'fast' }] } })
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
    const suggestion = 'Measure recovery after a short outage.'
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
    assert.equal(providerSignal.reason?.name, 'AbortError')
  } finally {
    held.resolve(fauxAssistantMessage('[]'))
    await env.close()
  }
})

test('follow-up inherits model thinking defaults and cancels an old request when the same model changes effort', async () => {
  const env = await openHubTestEnv({
    transport: 'http', builtinFactories: [createFollowUpPlugin], prefix: 'helmx-follow-up-thinking-',
    fauxOptions: { models: [{ id: 'faux-1' }, { id: 'fast', reasoning: true }] },
  })
  const { kernel, faux } = env
  const held = deferred<ReturnType<typeof fauxAssistantMessage>>()
  const providerStarted = deferred<AbortSignal>()
  try {
    await kernel.models.setDefaultModel(undefined, 'low')
    await kernel.models.setModelThinkingDefault('faux/fast', 'medium')
    const configure = (thinkingLevel?: ModelThinkingLevel) => kernel.plugins.setConfig(PLUGIN, {
      enabled: true, model: 'faux/fast', ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    })
    await configure()
    const { id } = await kernel.conversations.createConversation({ title: 'Follow-up thinking' })
    await runTurn(env, id, 'How does exponential backoff work?', [() => fauxAssistantMessage('Double the delay after each retry.')])
    const detail = await kernel.conversations.getConversationDetail(id, { view: 'dialogue', turns: 3 })
    const entry = detail.entries.findLast(item => item.kind === 'pi.assistant')
    assert.ok(entry)
    const generate = () => env.call('POST', ROUTE, { conversationId: id, input: { conversationId: id, entryId: entry.id, completionSeq: detail.completionSeq } })

    const inherited = 'Can you show the delays for the first three retries?'
    const explicitOff = 'How do we choose a limit on the delay?'
    const levels: Array<string | undefined> = []
    faux.setResponses([
      (_context, options) => {
        levels.push(options?.reasoning)
        return fauxAssistantMessage(JSON.stringify([inherited]))
      },
      (_context, options) => {
        levels.push(options?.reasoning)
        assert.ok(options?.signal)
        providerStarted.resolve(options.signal)
        return held.promise
      },
      (_context, options) => {
        levels.push(options?.reasoning)
        return fauxAssistantMessage(JSON.stringify([explicitOff]))
      },
    ])
    assert.deepEqual((await generate()).body, { suggestions: [inherited] })
    await configure('high')
    const pending = generate()
    const providerSignal = await Promise.race([
      providerStarted.promise,
      pending.then(response => { throw new Error(`The high-effort request finished before reaching the provider: ${response.raw}`) }),
    ])
    const aborted = deferred<void>()
    providerSignal.addEventListener('abort', () => aborted.resolve(), { once: true })
    await configure('off')
    await aborted.promise
    assert.deepEqual((await pending).body, { suggestions: [] })
    assert.deepEqual((await generate()).body, { suggestions: [explicitOff] })
    assert.deepEqual((await generate()).body, { suggestions: [explicitOff] })
    assert.deepEqual(levels, ['medium', 'high', undefined])
  } finally {
    held.resolve(fauxAssistantMessage('[]'))
    await env.close()
  }
})

test('follow-up receives only enabled memory for the current Profile and project', async () => {
  const env = await openHubTestEnv({ transport: 'http', builtinFactories: [createProjectsPlugin, createMemoryPlugin, createFollowUpPlugin], prefix: 'helmx-follow-up-memory-', fauxOptions: { models: [{ id: 'faux-1' }, { id: 'fast' }] } })
  const { kernel, faux } = env
  try {
    const { id, profileId } = await kernel.conversations.createConversation({ title: 'Memory scope' })
    const project = await kernel.plugins.invokeAction('builtin:projects', 'create', { name: 'Local Project' }) as { id: string }
    const other = await kernel.plugins.invokeAction('builtin:projects', 'create', { name: 'Other Project' }) as { id: string }
    await kernel.plugins.invokeAction('builtin:projects', 'attach', { projectId: project.id, conversationId: id })
    await kernel.plugins.invokeAction('builtin:memory', 'set', { profileId, text: 'PROFILE_PREF: Use concrete examples' })
    await kernel.plugins.invokeAction('builtin:memory', 'set', { projectId: project.id, text: 'LOCAL_PREF: Prefer deterministic fixtures' })
    await kernel.plugins.invokeAction('builtin:memory', 'set', { projectId: other.id, text: 'FOREIGN_PREF: Private project note' })
    await kernel.plugins.setConfig(PLUGIN, { enabled: true, model: 'faux/fast' })
    const prompts: string[] = []
    const generate = async (question: string) => {
      await runTurn(env, id, question, [() => fauxAssistantMessage('Measure the response time at the first token and the end of the reply.')])
      const detail = await kernel.conversations.getConversationDetail(id, { view: 'dialogue', turns: 3 })
      const entry = detail.entries.findLast(item => item.kind === 'pi.assistant')
      assert.ok(entry)
      faux.setResponses([(context) => {
        prompts.push(messageTextsOf(context.messages).join('\n'))
        return fauxAssistantMessage('[]')
      }])
      const response = await env.call('POST', ROUTE, { conversationId: id, input: { conversationId: id, entryId: entry.id, completionSeq: detail.completionSeq } })
      assert.equal(response.status, 200, response.raw)
      assert.deepEqual(response.body, { suggestions: [] })
    }
    await generate('How do we compare the two response paths?')
    assert.match(prompts[0]!, /PROFILE_PREF/)
    assert.match(prompts[0]!, /LOCAL_PREF/)
    assert.doesNotMatch(prompts[0]!, /FOREIGN_PREF/)

    await kernel.plugins.invokeAction('builtin:memory', 'configure', { projectId: project.id, enabled: false })
    await generate('What should the latency report include?')
    assert.match(prompts[1]!, /PROFILE_PREF/)
    assert.doesNotMatch(prompts[1]!, /LOCAL_PREF|FOREIGN_PREF/)

    await kernel.plugins.disable('builtin:memory')
    await generate('How can we verify the final result?')
    assert.doesNotMatch(prompts[2]!, /PROFILE_PREF|LOCAL_PREF|FOREIGN_PREF/)
  } finally {
    await env.close()
  }
})
