import { createModels, type Provider } from '@earendil-works/pi-ai/models'
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import type { TranscriptContext } from '@earendil-works/pi-ai'
import { HelmxError } from '@helmx/protocol'
import { describe, it } from 'vitest'
import assert from 'node:assert/strict'
import { type CleanupRegistrar } from './helpers.js'
import { openTestRuntime } from './helpers/runtime-fixture.js'

interface Captured { context: TranscriptContext; maxTokens: number | undefined; signal: AbortSignal | undefined }

const transcriptText = (ctx: TranscriptContext) =>
  ctx.messages.map((m) => (typeof m.content === 'string' ? m.content : m.content.map((b) => (b.type === 'text' ? b.text : '')).join(''))).join('\n')

function captureProvider(base: Provider, sink: Captured[]): Provider {
  const original = base.streamSimple.bind(base)
  return {
    ...base,
    streamSimple: (...args: Parameters<typeof original>) => {
      sink.push({ context: args[1]!, maxTokens: args[2]?.maxTokens, signal: args[2]?.signal })
      return original(...args)
    },
  }
}

async function openEnv(t: CleanupRegistrar, model = 'faux/faux-1') {
  const models = createModels()
  const capturedA: Captured[] = []
  const capturedB: Captured[] = []
  const fauxA = fauxProvider()
  const fauxB = fauxProvider({ provider: 'faux-b', models: [{ id: 'override-model' }] })
  models.setProvider(captureProvider(fauxA.provider, capturedA))
  models.setProvider(captureProvider(fauxB.provider, capturedB))
  const kernel = await openTestRuntime(t, { prefix: 'helmx-kernel-text-port-', model, models: models as never, autoResume: false })
  return { kernel, capturedA, capturedB, fauxA, fauxB }
}

describe('completeConversationText (generic kernel model port)', () => {
  it('passes maxTokens in options (omitted from Context along with tools), routes systemPrompt/text, and redacts input+output', async (t) => {
    const env = await openEnv(t)
    env.fauxA.setResponses([fauxAssistantMessage('plain output')])
    assert.equal(await env.kernel.conversations.completeConversationText({
      conversationId: 1, systemPrompt: 'SYS-PROMPT-MARKER', text: 'USER-TEXT-MARKER', maxTokens: 640,
    }), 'plain output')
    const c0 = env.capturedA[0]!
    assert.equal(c0.maxTokens, 640)
    const ctxRec = c0.context as unknown as Record<string, unknown>
    assert.equal('maxTokens' in ctxRec, false)
    assert.equal('tools' in ctxRec, false)
    const full0 = transcriptText(c0.context)
    assert.ok(full0.includes('SYS-PROMPT-MARKER') && full0.includes('USER-TEXT-MARKER'))

    // Redaction on both input and output
    env.kernel.stash.addRedaction('SECRET-INPUT-42')
    env.kernel.stash.addRedaction('SECRET-OUTPUT-99')
    env.fauxA.setResponses([fauxAssistantMessage('result contains SECRET-OUTPUT-99')])
    const redacted = await env.kernel.conversations.completeConversationText({
      conversationId: 1, systemPrompt: 'hint SECRET-INPUT-42', text: 'snap SECRET-INPUT-42',
    })
    assert.ok(!redacted.includes('SECRET-OUTPUT-99') && redacted.includes('[REDACTED'))
    const full1 = transcriptText(env.capturedA[1]!.context)
    assert.ok(!full1.includes('SECRET-INPUT-42') && full1.includes('[REDACTED'))
  })

  it('routes conversation & explicit model overrides and enforces disabled-model checks', async (t) => {
    const env = await openEnv(t)
    const conv = await env.kernel.conversations.createConversation({ title: 'override' })
    await env.kernel.conversations.updateConversation(conv.id, { model: 'faux-b/override-model' })
    env.fauxB.setResponses([fauxAssistantMessage('from override model'), fauxAssistantMessage('from explicit model')])

    assert.equal(await env.kernel.conversations.completeConversationText({ conversationId: conv.id, systemPrompt: 's', text: 't', maxTokens: 512 }), 'from override model')
    assert.equal(env.capturedB.length, 1)
    assert.equal(env.capturedB[0]!.maxTokens, 512)
    assert.equal(env.capturedA.length, 0)

    assert.equal(await env.kernel.conversations.completeConversationText({ conversationId: 1, model: 'faux-b/override-model', systemPrompt: 's', text: 't' }), 'from explicit model')
    assert.equal(env.capturedB.length, 2)
    assert.equal(env.capturedA.length, 0)

    await env.kernel.models.setDisabledModels('faux-b', ['override-model'])
    await assert.rejects(
      env.kernel.conversations.completeConversationText({ conversationId: 1, model: 'faux-b/override-model', systemPrompt: 's', text: 't' }),
      (e: unknown) => e instanceof HelmxError && e.code === 'model_disabled',
    )
  })

  it('rejects error/length stopReasons, missing conv (404), pre-aborted signal, and unconfigured global model', async (t) => {
    const env = await openEnv(t)
    for (const stopReason of ['error', 'length'] as const) {
      env.fauxA.setResponses([fauxAssistantMessage('partial', { stopReason })])
      await assert.rejects(
        env.kernel.conversations.completeConversationText({ conversationId: 1, systemPrompt: 's', text: 't' }),
        (e: unknown) => e instanceof HelmxError && e.code === 'model_completion_unavailable' && (stopReason !== 'error' || e.message.includes('error')),
      )
    }

    await assert.rejects(
      env.kernel.conversations.completeConversationText({ conversationId: 999_999, systemPrompt: 's', text: 't' }),
      (e: unknown) => e instanceof HelmxError && e.code === 'not_found',
    )
    const callsBefore = env.capturedA.length
    const ac = new AbortController()
    ac.abort()
    await assert.rejects(env.kernel.conversations.completeConversationText({ conversationId: 1, systemPrompt: 's', text: 't', signal: ac.signal }))
    assert.equal(env.capturedA.length, callsBefore)

    // Unconfigured global model never falls back to another registered provider
    const models = createModels()
    const fauxB = fauxProvider({ provider: 'faux-b', models: [{ id: 'other' }] })
    models.setProvider(fauxB.provider)
    const bare = await openTestRuntime(t, { prefix: 'helmx-kernel-text-bare-', models: models as never, autoResume: false })
    await assert.rejects(
      bare.conversations.completeConversationText({ conversationId: 1, systemPrompt: 's', text: 't' }),
      (e: unknown) => e instanceof HelmxError && e.code === 'model_not_configured',
    )
    assert.equal(fauxB.state.callCount, 0)
  })
})
