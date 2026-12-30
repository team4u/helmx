import assert from 'node:assert/strict'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import {
  createAssistantMessageEventStream, createModels, createProvider,
  type AssistantMessage, type Context, type Model, type ProviderStreams, type TranscriptContext,
} from '@earendil-works/pi-ai'
import { LiveDoc } from '@earendil-works/pi-durable'
import { createEnvFabric } from '@helmx/envfabric'
import { createPlatform } from '@helmx/platform'
import type { ContentProtection, ContentRequestScope } from '@helmx/protocol'
import { useTempDir } from '@helmx/test-kit/node'
import { it } from 'vitest'
import { completeConversationText } from '../src/runtime/conversation-service/attachments-submissions.js'
import type { ConversationCtx } from '../src/runtime/conversation-service/ctx.js'
import { wrapModelsForCompaction } from '../src/runtime/models.js'
import { bootstrapKernelRuntime } from '../src/runtime/runtime-bootstrap.js'
import { scanSdkEntries } from '../src/runtime/sdk-ids.js'
import { ModelStreamObserver, wrapModelsForStreamObservation } from '../src/runtime/stream-observer.js'
import { deferred, waitFor } from './helpers.js'
import { makeAssistantReply, makeTestModel } from './helpers/conv-fixture.js'

const privateText = 'private-model-value'
const protectedText = '{{HX_TEST_ref}}'
const managed = 'host-managed-credential'
const redact = (text: string) => text.replaceAll(managed, '[managed]')
const failurePattern = /Model content protection rejected the operation/
const replacePrivate = (text: string) => text.replaceAll(privateText, protectedText)
const modelProvider = 'protect-test'
const currentModel = makeTestModel(modelProvider, 'current', { baseUrl: 'https://current.example.test/v1' })
const summaryModel = makeTestModel(modelProvider, 'summary', { baseUrl: 'https://summary.example.test/v1' })

function fixture(request: ProviderStreams['streamSimple'], authUrl?: string, fetchDeferred?: ProviderStreams['fetchDeferred']) {
  const models = createModels()
  let authCalls = 0
  models.setProvider(createProvider({
    id: modelProvider,
    models: [currentModel, summaryModel],
    api: { stream: request, streamSimple: request, ...(fetchDeferred ? { fetchDeferred } : {}) },
    auth: { apiKey: { name: 'test', resolve: async () => {
      authCalls++
      return { auth: { apiKey: 'key', ...(authUrl ? { baseUrl: authUrl } : {}) }, source: 'test' }
    } } },
  }))
  return { models, get authCalls() { return authCalls } }
}

function protect(overrides: Partial<ContentProtection> = {}): ContentProtection {
  return {
    request: () => ({ project: replacePrivate, finish() {} }),
    capture: (_id, text) => replacePrivate(text),
    authorize: async () => ({ values: new Map(), assertCurrent() {} }),
    ...overrides,
  }
}

function reply(model: Model<string>, text: string, errorMessage?: string): AssistantMessage {
  const message = makeAssistantReply(model.provider, model.id, text, { stopReason: errorMessage ? 'error' : 'stop' })
  return { ...message, api: model.api, ...(errorMessage === undefined ? {} : { errorMessage }) }
}

function settled(message: AssistantMessage) {
  const stream = createAssistantMessageEventStream()
  stream.end(message)
  return stream
}

it('projects private transcript copies after managed redaction using the endpoint selected by authentication', async () => {
  const calls: TranscriptContext[] = []
  const scopes: ContentRequestScope[] = []
  let finished = 0
  const source = fixture((model, context) => {
    assert.equal(finished, 1)
    assert.equal(model.baseUrl, 'https://resolved.example.test/v1')
    calls.push(context)
    return settled(reply(model, privateText))
  }, 'https://resolved.example.test/v1')
  const protection = protect({ request(scope) {
    scopes.push(scope)
    return {
      project(text) { assert.ok(!text.includes(managed)); return replacePrivate(text) },
      finish() { finished++ },
    }
  } })
  const content = { get: () => protection, resolveScope: async () => ({ conversationId: 7, taskId: 12, attempt: 3 }) }
  const wrapped = wrapModelsForStreamObservation(source.models, () => undefined, redact, undefined, content)
  const tools = [{ name: privateText, description: privateText, parameters: { type: 'object' } }]
  const image = { type: 'image' as const, data: privateText, mimeType: 'image/png' }
  const call = { type: 'toolCall' as const, id: privateText, name: 'read', thoughtSignature: privateText, arguments: { [privateText]: [privateText, false] } }
  const assistant = { ...reply(currentModel, ''), content: [call, { type: 'thinking' as const, thinking: privateText, thinkingSignature: privateText }] }
  const context: Context = { systemPrompt: managed, tools, messages: [
    { role: 'system', content: privateText, sections: { [privateText]: privateText, removed: null }, timestamp: 0 },
    { role: 'user', content: [{ type: 'text', text: privateText, textSignature: privateText }, image], timestamp: 0 },
    assistant,
    { role: 'toolResult', toolCallId: privateText, toolName: 'read', content: [{ type: 'text', text: privateText }, image], isError: false, timestamp: 0 },
  ] }
  const snapshot = structuredClone(context)
  assert.deepEqual((await wrapped.streamSimple(currentModel, context).result()).content, [{ type: 'text', text: protectedText }])
  assert.equal(source.authCalls, 1)
  assert.deepEqual(context, snapshot)
  assert.deepEqual(scopes, [{ conversationId: 7, taskId: 12, attempt: 3, provider: modelProvider, baseUrl: 'https://resolved.example.test/v1' }])
  assert.deepEqual(calls[0]?.messages, [
    { role: 'system', content: '[managed]', timestamp: 0, toolsAdded: tools },
    { role: 'system', content: protectedText, sections: { [privateText]: protectedText, removed: null }, timestamp: 0 },
    { role: 'user', content: [{ type: 'text', text: protectedText, textSignature: privateText }, image], timestamp: 0 },
    { ...assistant, content: [{ ...call, arguments: { [protectedText]: [protectedText, false] } }, { type: 'thinking', thinking: protectedText, thinkingSignature: privateText }] },
    { role: 'toolResult', toolCallId: privateText, toolName: 'read', content: [{ type: 'text', text: protectedText }, image], isError: false, timestamp: 0 },
  ])
})

it('protects adjacent terminal text and reasoning blocks before storing and before dispatch', async () => {
  const parts = [privateText.slice(0, 4), privateText.slice(4)]
  const { models } = fixture((model, context) => {
    const user = context.messages.find(m => m.role === 'user')
    assert.ok(user && Array.isArray(user.content))
    assert.deepEqual(user.content, [{ type: 'text', text: protectedText }, { type: 'text', text: '' }])
    return settled({ ...reply(model, ''), content: parts.map(thinking => ({ type: 'thinking', thinking, thinkingSignature: 'signed' })) })
  })
  const wrapped = wrapModelsForStreamObservation(models, () => undefined, redact, undefined, {
    get: () => protect(), resolveScope: async () => ({ conversationId: 7 }),
  })
  const message = await wrapped.streamSimple(currentModel, { messages: [
    { role: 'user', content: parts.map(text => ({ type: 'text', text })), timestamp: 1 },
  ] }).result()
  assert.deepEqual(message.content, [
    { type: 'thinking', thinking: protectedText, thinkingSignature: 'signed' },
    { type: 'thinking', thinking: '', thinkingSignature: 'signed' },
  ])
})

it('pins the Azure endpoint that was used to project the request', async () => {
  const endpoint = 'https://target.openai.azure.com/openai/v1'
  const scopes: ContentRequestScope[] = []
  const { models } = fixture((model, _context, options) => {
    assert.equal(model.baseUrl, endpoint)
    assert.equal(options?.env?.['AZURE_OPENAI_BASE_URL'], endpoint)
    return settled(reply(model, 'success'))
  }, 'https://catalog.openai.azure.com/openai/v1')
  const wrapper = wrapModelsForStreamObservation(models, () => undefined, redact, undefined, {
    get: () => protect({ request(scope) { scopes.push(scope); return { project: replacePrivate, finish() {} } } }),
    resolveScope: async () => ({ conversationId: 7 }),
  })
  const message = await wrapper.streamSimple({ ...currentModel, api: 'azure-openai-responses' }, { messages: [] }, {
    env: { AZURE_OPENAI_BASE_URL: 'https://target.openai.azure.com/openai' },
  }).result()
  assert.equal(message.stopReason, 'stop')
  assert.deepEqual(scopes, [{ conversationId: 7, provider: modelProvider, baseUrl: endpoint }])
})

it.each(['stop', 'aborted', 'error'] as const)('shields stream and result from split text and raw tool JSON on %s', async (stopReason) => {
  const release = deferred<void>()
  const textPrefix = 'private-model-'
  const multiline = 'private line\nsecond line'
  const providerStream = createAssistantMessageEventStream()
  const { models } = fixture(() => providerStream)
  const observed: string[] = []
  const observer = new ModelStreamObserver({ emit: (event) => observed.push(event.kind) })
  const controller = new AbortController()
  const { signal } = controller
  observer.registerRequest(signal, { conversationId: 7, taskId: 12, attempt: 3 })
  const wrapped = wrapModelsForStreamObservation(models, () => observer, redact, undefined, {
    get: () => protect({ capture: (_id, text) => replacePrivate(text).replaceAll(multiline, '[multiline]') }),
    resolveScope: async (_options, meta) => { assert.ok(meta); return meta },
  })
  const stream = wrapped.streamSimple(currentModel, { messages: [] }, { signal })
  const partial: AssistantMessage = { ...reply(currentModel, ''), content: [
    { type: 'text', text: `private line\n${textPrefix}` }, { type: 'toolCall', id: 'call', name: 'bash', arguments: { cmd: textPrefix } },
  ] }
  providerStream.push({ type: 'start', partial })
  providerStream.push({ type: 'text_delta', contentIndex: 0, delta: 'private line\n', partial })
  providerStream.push({ type: 'toolcall_start', contentIndex: 1, partial })
  providerStream.push({ type: 'toolcall_delta', contentIndex: 1, delta: '{"cmd":"private-model-', partial })
  const seen: unknown[] = []
  const iteration = (async () => { for await (const event of stream) seen.push(event) })()
  void release.promise.then(() => {
    providerStream.push({ type: 'text_delta', contentIndex: 0, delta: `second line ${privateText}`, partial })
    providerStream.push({ type: 'toolcall_delta', contentIndex: 1, delta: 'value"}', partial })
    const message: AssistantMessage = {
      ...reply(currentModel, privateText, stopReason === 'stop' ? undefined : `provider failed: ${privateText}`),
      stopReason,
      content: [{ type: 'text', text: `${multiline} ${privateText}` }, { type: 'toolCall', id: 'call', name: 'bash', arguments: { cmd: privateText }, argumentsError: privateText }],
      diagnostics: [{ type: 'provider_error', timestamp: 0, error: { code: 401, message: privateText, stack: privateText }, details: { reason: privateText } }],
    }
    if (stopReason === 'aborted') controller.abort()
    if (stopReason === 'stop') providerStream.push({ type: 'done', reason: 'stop', message })
    else providerStream.push({ type: 'error', reason: stopReason, error: message })
  })
  try {
    await waitFor(() => observed.filter((kind) => kind === 'delta').length === 2)
    assert.deepEqual(seen, [])
  } finally { release.resolve() }
  const result = await stream.result()
  await iteration
  assert.deepEqual(seen, stopReason === 'stop' ? [{ type: 'done', reason: 'stop', message: result }] : [{ type: 'error', reason: stopReason, error: result }])
  if (stopReason === 'stop') {
    assert.deepEqual(result.content, [
      { type: 'text', text: `[multiline] ${protectedText}` },
      { type: 'toolCall', id: 'call', name: 'bash', arguments: { cmd: protectedText }, argumentsError: protectedText },
    ])
  } else assert.deepEqual(result.content, [])
  assert.ok(!JSON.stringify(result).includes(textPrefix))
  assert.equal(result.errorMessage, stopReason === 'stop' ? undefined : `provider failed: ${protectedText}`)
  assert.deepEqual(result.diagnostics?.[0]?.error, { code: 401, message: protectedText, stack: protectedText })
})

it('routes compaction fallback through a fresh projection and fails closed on either destination', async () => {
  const requests: string[] = [], finished: string[] = [], diagnostics: unknown[] = []
  const providerInput: TranscriptContext[] = []
  let blockAt: string | undefined
  const { models } = fixture((model, context) => {
    requests.push(model.id)
    providerInput.push(context)
    return settled(model.id === summaryModel.id ? reply(model, '', `429 insufficient_quota: ${privateText}`) : reply(model, privateText))
  })
  const protection = protect({ request(scope) {
    assert.equal(scope.conversationId, 5)
    const url = scope.baseUrl!
    return {
      project: (text) => text.replaceAll(privateText, url),
      finish() { finished.push(url); if (url === blockAt) throw new Error(privateText) },
    }
  } })
  const wrapped = wrapModelsForCompaction(models, () => ({
    model: `${modelProvider}/summary`, isDisabled: () => false, emitDiagnostic: (event) => diagnostics.push(event),
  }), undefined, { get: () => protection, resolveScope: async () => ({ conversationId: 5 }), redact })
  const context: Context = { messages: [
    { role: 'system', content: 'You are a context summarization assistant.', timestamp: 0 },
    { role: 'user', content: privateText, timestamp: 0 },
  ] }
  const complete = () => wrapped.completeSimple(currentModel, context, { cacheRetention: 'none' })
  assert.deepEqual((await complete()).content, [{ type: 'text', text: protectedText }])
  assert.deepEqual(requests.splice(0), ['summary', 'current'])
  assert.deepEqual(finished.splice(0), [summaryModel.baseUrl, currentModel.baseUrl])
  assert.deepEqual(providerInput.map((ctx) => ctx.messages[1]?.content), [summaryModel.baseUrl, currentModel.baseUrl])
  assert.ok(!JSON.stringify(diagnostics).includes(privateText))
  blockAt = summaryModel.baseUrl
  await assert.rejects(complete, failurePattern)
  assert.deepEqual(requests.splice(0), [])
  assert.deepEqual(finished.splice(0), [summaryModel.baseUrl])
  blockAt = currentModel.baseUrl
  await assert.rejects(complete, failurePattern)
  assert.deepEqual(requests.splice(0), ['summary'])
  assert.deepEqual(finished, [summaryModel.baseUrl, currentModel.baseUrl])
})

it('uses the real durable task scope for chat and compaction without observer metadata and preserves the disabled path', async (t) => {
  let sends = 0, polls = 0, deferResponse = false
  const scopes: ContentRequestScope[] = [], captures: Array<number | undefined> = []
  const inputs: string[] = [], diagnostics: unknown[] = []
  const { models } = fixture((model, context) => {
    sends++
    inputs.push(JSON.stringify(context.messages))
    if (deferResponse) return settled({
      ...reply(model, ''), stopReason: 'deferred',
      deferred: { provider: model.provider, api: model.api, modelId: model.id, id: 'pending-result', pollAfterMs: 0 },
    })
    return settled(reply(model, privateText))
  }, undefined, (model, handle) => {
    polls++
    assert.equal(handle.id, 'pending-result')
    return settled(reply(model, privateText))
  })
  const dataDir = useTempDir(t, 'helmx-model-protection-')
  const ctx = BACKGROUND_CONTEXT
  const boot = await bootstrapKernelRuntime({ dataDir, models, platform: createPlatform, execution: createEnvFabric, onDiagnostic: (event) => diagnostics.push(event) })
  t.onTestFinished(async () => { await boot.harness.close(ctx); await boot.store.close(); await boot.database.close() })
  boot.setCompactionSettingsResolver(() => ({ keepRecentTokens: 50 }))
  const conv = await boot.harness.root(ctx, { agent: { model: { provider: modelProvider, modelId: currentModel.id } } })
  let enabled = true, block = false, captureFails = false
  const protection = protect({
    request(scope) { scopes.push(scope); return { project: replacePrivate, finish() { if (block) throw new Error(privateText) } } },
    capture(id, text) { captures.push(id); if (captureFails) throw new Error(privateText); return replacePrivate(text) },
  })
  boot.setContentProtection(() => enabled ? protection : undefined)
  const submit = async (content: string) => { await conv.submit({ type: 'input', content }, ctx); await conv.waitForIdle(ctx) }
  await submit(privateText.repeat(200))
  await submit('next prompt '.repeat(200))
  const taskId = await conv.compact(`compact ${privateText}`, ctx)
  const outcome = await boot.harness.waitForTask(taskId, ctx)
  assert.equal(outcome.state.outcome.status, 'completed')
  assert.equal(sends, 3)
  assert.equal(scopes[2]?.taskId, taskId)
  assert.ok(scopes.every((scope) => scope.conversationId === conv.id && scope.taskId && scope.attempt === 1))
  assert.ok(captures.length > 0 && captures.every((id) => id === conv.id))
  assert.ok(inputs.every((text) => !text.includes(privateText)))
  assert.ok(inputs[2]?.includes(`compact ${protectedText}`))
  const entries = () => scanSdkEntries(conv, 'ascending', 30, undefined, ctx)
  const assistantEntries = (await entries()).items.filter((entry) => entry.kind === 'pi.assistant' || entry.kind === 'pi.compaction')
  assert.ok(assistantEntries.some((entry) => entry.kind === 'pi.compaction'))
  assert.ok(assistantEntries.every((entry) => !JSON.stringify(entry).includes(privateText)))

  deferResponse = true
  await submit('poll for a response')
  assert.equal(polls, 1)
  assert.equal(captures.at(-1), conv.id)
  assert.ok(JSON.stringify((await entries()).items.at(-1)).includes(protectedText))
  deferResponse = false

  captureFails = true
  await submit('a response that fails capture')
  const live = await boot.harness.snapshot(LiveDoc, conv.id, ctx)
  assert.ok(!JSON.stringify(live).includes(privateText))
  assert.ok(JSON.stringify(await entries()).includes('Model content protection rejected'))
  assert.ok(!JSON.stringify(diagnostics).includes(privateText))

  block = true
  const sendsBeforeBlock = sends
  await submit('a request that fails projection')
  assert.equal(sends, sendsBeforeBlock)

  enabled = false
  const before = [captures.length, scopes.length]
  await submit('plugin disabled')
  assert.deepEqual([captures.length, scopes.length], before)
  assert.ok(JSON.stringify((await entries()).items.at(-1)).includes(privateText))
})

it('protects stateless completeText and never sends after a projection error', async () => {
  let sent = 0, finish = 0, block = false
  const scopes: ContentRequestScope[] = [], captures: Array<number | undefined> = []
  const { models } = fixture((model, context) => {
    sent++
    assert.ok(!JSON.stringify(context.messages).includes(privateText))
    assert.ok(!JSON.stringify(context.messages).includes(managed))
    return settled(reply(model, privateText))
  })
  const protection = protect({
    request(scope) { scopes.push(scope); return {
      project(text) { if (block) throw new Error(privateText); return replacePrivate(text) },
      finish() { finish++ },
    } },
    capture(id, text) { captures.push(id); return replacePrivate(text) },
  })
  const ctx = {
    contentProtection: () => protection,
    stash: { redact },
    registry: {
      defaultModel: `${modelProvider}/current`, models, isModelDisabled: () => false,
      resolveModelRef: () => ({ provider: modelProvider, modelId: currentModel.id }),
    },
  } as unknown as ConversationCtx
  const input = { systemPrompt: managed, text: privateText }
  assert.equal(await completeConversationText(ctx, input), protectedText)
  block = true
  await assert.rejects(completeConversationText(ctx, input), failurePattern)
  assert.equal(sent, 1)
  assert.equal(finish, 2)
  assert.ok(scopes.every((scope) => scope.conversationId === undefined && scope.provider === modelProvider && scope.baseUrl === currentModel.baseUrl))
  assert.ok(captures.length > 0 && captures.every((id) => id === undefined))
})
