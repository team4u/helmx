/**
 * Kernel turn context receipt (`buildTurnContextEvent`, `EventHub.dispatchTransientTurnContext`,
 * `KernelRuntime` + `HookBridge`, and `inheritPromptPrefix`) tests.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import type { Message } from '@earendil-works/pi-ai'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError, type ConversationTurnContextEvent, type HelmxEventFrame } from '@helmx/protocol'
import { estimateTokens } from '../src/runtime/context-usage.js'
import { EventHub } from '../src/runtime/events.js'
import { emptySnapshot } from './helpers/event-stream-sink.js'
import { buildTurnContextEvent } from '../src/runtime/turn-context-receipt.js'
import { fauxToolMsg } from './helpers.js'
import { submitAndWait, openTestRuntime } from './helpers/runtime-fixture.js'
import { makeTestPlugin } from './helpers/plugin-fixture.js'

const sampleTurnContext = (overrides: Partial<ConversationTurnContextEvent> = {}): ConversationTurnContextEvent => ({
  type: 'conversation.turn_context',
  conversationId: 4,
  taskId: 12,
  attempt: 1,
  model: 'faux/faux-1',
  at: 1234,
  baseSystemChars: 100,
  baseSystemSha256: 'a'.repeat(64),
  sections: [{ id: 'profile.system', chars: 50, sha256: 'b'.repeat(64) }],
  sectionsChars: 50,
  sectionsSha256: 'c'.repeat(64),
  toolCount: 1,
  toolNames: ['bash'],
  toolsChars: 80,
  toolsSha256: 'd'.repeat(64),
  prefixSha256: 'e'.repeat(64),
  historyMessageCount: 1,
  historyChars: 20,
  historyEstimatedTokens: 5,
  totalEstimatedTokens: 63,
  ...overrides,
})

describe('buildTurnContextEvent & EventHub.dispatchTransientTurnContext', () => {
  it('measures delivered SDK tools only, respects section order, flags warn tone, counts images as 4800 chars, and redacts before hashing', () => {
    const secret = 'sk-super-secret-value-12345'
    const redact = (text: string) => text.replaceAll(secret, '[REDACTED]')
    const schema = { type: 'object', properties: { q: { type: 'string' } } }
    const userMsg = {
      role: 'user',
      content: [{ type: 'text', text: 'look at this' }, { type: 'image', data: 'base64...', mimeType: 'image/png' }],
      timestamp: 2,
    } as unknown as Message
    const build = (sections: Record<string, string>) =>
      buildTurnContextEvent({
        conversationId: 3, taskId: 9, attempt: 2, model: 'openai/gpt-5', at: 5000, redact,
        finalMessages: [
          {
            role: 'system', content: 'base header', sections, timestamp: 1,
            toolsAdded: [{
              name: 'read', description: 'Read a file', parameters: schema,
              structuredOutputSchema: { type: 'object', properties: { enormous: { type: 'string' } } },
              presentationMetaSchema: { type: 'object', properties: { meta: { type: 'string' } } },
            }],
          } as unknown as Message,
          userMsg,
        ],
      })

    const eventA = build({ 'profile.system': `hello ${secret}`, 'profile.assets-missing': 'SYSTEM.md missing', 'profile.agents-unavailable': 'AGENTS offline' })
    assert.deepEqual(
      [eventA.toolCount, eventA.toolNames, eventA.toolsChars, eventA.sections.map((s) => s.tone)],
      [1, ['read'], JSON.stringify([{ name: 'read', description: 'Read a file', parameters: schema }]).length, [undefined, 'warn', 'warn']],
    )
    assert.deepEqual([eventA.historyMessageCount, eventA.historyChars, eventA.historyEstimatedTokens], [1, 'look at this'.length + 4800, estimateTokens(userMsg)])

    const preRedacted = build({ 'profile.system': 'hello [REDACTED]', 'profile.assets-missing': 'SYSTEM.md missing', 'profile.agents-unavailable': 'AGENTS offline' })
    assert.deepEqual([eventA.sections[0]!.sha256, eventA.prefixSha256], [preRedacted.sections[0]!.sha256, preRedacted.prefixSha256])

    const reordered = build({ 'profile.assets-missing': 'SYSTEM.md missing', 'profile.system': `hello ${secret}`, 'profile.agents-unavailable': 'AGENTS offline' })
    assert.notEqual(reordered.sectionsSha256, eventA.sectionsSha256)
    assert.notEqual(reordered.prefixSha256, eventA.prefixSha256)
  })

  it('dispatchTransientTurnContext delivers internally with seq=0 and zero SSE broadcast, while publish rejects it', () => {
    const hub = new EventHub({ initialSeq: 0, snapshot: emptySnapshot })
    const durable: HelmxEventFrame[] = []
    const internal: unknown[] = []
    hub.subscribe((f) => durable.push(f))
    hub.setHostDispatcher((ev) => { internal.push(ev) })

    const sample = sampleTurnContext()
    assert.throws(() => hub.publish('conversation.turn_context', sample), HelmxError)
    hub.dispatchTransientTurnContext(sample)
    assert.deepEqual([hub.seq, durable.length, internal], [0, 0, [sample]])
    hub.close()
  })
})

describe('KernelRuntime real conversation.turn_context integration', () => {
  it('emits conversation.turn_context without mutating hooks, keeps SSE clean, and rejects plugin emitEvent spoofing', async (t) => {
    const kernel = await openTestRuntime(t)
    const received: ConversationTurnContextEvent[] = []
    const sseFrames: HelmxEventFrame[] = []
    t.onTestFinished(kernel.events.subscribe((f) => sseFrames.push(f)))

    let spoofError: unknown
    await kernel.plugins.register(makeTestPlugin('test:turn-context-observer', (ctx) => {
      ctx.host.onEvent('conversation.turn_context', (ev) => { received.push(ev) })
      try { ctx.host.emitEvent('conversation.turn_context', sampleTurnContext({ conversationId: 1, taskId: 1, model: 'fake' }) as never) } catch (err) { spoofError = err }
    }))
    assert.ok(spoofError instanceof HelmxError && spoofError.code === 'invalid_event')

    const conv = await kernel.conversations.createConversation({ title: 'turn context e2e' })
    kernel.__faux.setResponses([fauxAssistantMessage('first answer'), fauxAssistantMessage('second answer')])
    for (const msg of ['turn one', 'turn two']) {
      await submitAndWait(kernel.conversations, conv.id, msg)
    }

    assert.equal(received.length, 2)
    const [first, second] = received as [ConversationTurnContextEvent, ConversationTurnContextEvent]
    assert.deepEqual([first.conversationId, first.model, first.historyMessageCount, second.historyMessageCount], [conv.id, 'faux/faux-1', 1, 3])
    assert.ok(first.toolCount > 0 && second.prefixSha256 === first.prefixSha256 && second.totalEstimatedTokens >= first.totalEstimatedTokens)
    assert.equal(sseFrames.some((f) => f.event.type === 'conversation.turn_context'), false)
  })

  it('projects fresh dynamic context before the SDK input across tool rounds and frozen forks without writing history', async t => {
    const kernel = await openTestRuntime(t)
    const requests: Message[][] = []
    const prefixes: string[] = []
    const histories: string[] = []
    t.onTestFinished(kernel.stash.addRedaction('SECRET_DYNAMIC_TOKEN'))
    await kernel.plugins.register(makeTestPlugin('test:dynamic', ctx => {
      ctx.hook.onBeforeTurn(turn => {
        histories.push(JSON.stringify(turn.messages))
        const text = `ephemeral-${turn.conversation.id}-${histories.length} </item> SECRET_DYNAMIC_TOKEN`
        return { action: 'transform', value: { ...turn, dynamicContext: [{ id: 'sample', text }] } }
      })
      ctx.host.onEvent('conversation.turn_context', ev => { prefixes.push(ev.prefixSha256) })
    }))
    const parent = await kernel.conversations.createConversation({ title: 'parent' })
    kernel.__faux.setResponses([fauxToolMsg('run_action', { discover: true }), fauxAssistantMessage('done'), fauxAssistantMessage('fork done')]
      .map(reply => ctx => { requests.push([...ctx.messages]); return reply }))
    await submitAndWait(kernel.conversations, parent.id, 'initial')
    const fork = await kernel.conversations.forkConversation(parent.id, { inheritPromptPrefix: true })
    await submitAndWait(kernel.conversations, fork.id, 'follow-up')
    assert.equal(requests.length, 3)
    assert.equal(new Set(prefixes).size, 1)
    for (const [i, messages] of requests.entries()) {
      const input = messages.findLastIndex(m => m.role === 'user')
      const context = messages[input - 1]!
      assert.equal(context.role, 'user')
      assert.ok(JSON.stringify(context).includes(`ephemeral-${i === 2 ? fork.id : parent.id}-${i + 1} &lt;/item&gt;`))
      assert.equal(JSON.stringify(messages).split('ephemeral-').length, 2)
      assert.ok(!JSON.stringify(messages).includes('SECRET_DYNAMIC_TOKEN'))
      assert.ok(JSON.stringify(messages[input]).includes(i === 2 ? 'follow-up' : 'initial'))
      if (i === 1) assert.deepEqual(messages.slice(input + 1).map(m => m.role), ['assistant', 'toolResult'])
    }
    assert.ok(histories.every(history => !history.includes('ephemeral-')))
    for (const { id } of [parent, fork]) {
      const { entries } = await kernel.conversations.getConversationDetail(id)
      assert.ok(!JSON.stringify(entries).includes('ephemeral-'))
    }
  })

  it('inheritPromptPrefix freezes converged parent prefix for same-model forks and falls back on model, plugin epoch, or reset', async (t) => {
    const kernel = await openTestRuntime(t, { fauxOptions: { models: [{ id: 'faux-1' }, { id: 'faux-2' }] } })
    const eventsByConv = new Map<number, ConversationTurnContextEvent[]>()
    let dynamicCounter = 0

    await kernel.plugins.register(makeTestPlugin('test:prefix-hooks', (ctx) => {
      ctx.hook.onBeforeTurn((turn) => {
        dynamicCounter += 1
        return { action: 'transform', value: { ...turn, sections: [...turn.sections, { id: 'test:ephemeral', text: `dynamic-nonce-${dynamicCounter}` }] } }
      })
      ctx.host.onEvent('conversation.turn_context', (ev) => {
        const list = eventsByConv.get(ev.conversationId) ?? []
        list.push(ev)
        eventsByConv.set(ev.conversationId, list)
      })
    }))
    await kernel.plugins.register({ id: 'test:epoch-bumper', definePlugin() {} })

    const runTurn = async (id: number, text: string) => {
      await submitAndWait(kernel.conversations, id, text)
      return eventsByConv.get(id)!.at(-1)!
    }
    const forkInherited = (id: number) => kernel.conversations.forkConversation(id, { ownedBy: 'helmx', inheritPromptPrefix: true })

    kernel.__faux.setResponses(['parent', 'same-model', 'cross-model', 'post-disable', 'post-reset'].map((s) => fauxAssistantMessage(`${s} ok`)))
    const parent = await kernel.conversations.createConversation({ title: 'parent' })
    const parentR = await runTurn(parent.id, 'hello parent')
    assert.ok(parentR.sections.some((s) => s.id === 'test:ephemeral'))
    assert.ok(parentR.sections.some((s) => s.id === 'prompt.tools.run_action'))

    // 1. Same-model fork freezes exact parent prefix
    const sameR = await runTurn((await forkInherited(parent.id)).id, 'side question')
    assert.deepEqual([sameR.prefixSha256, sameR.sectionsSha256, sameR.toolsSha256], [parentR.prefixSha256, parentR.sectionsSha256, parentR.toolsSha256])

    // 2. Cross-model fork invalidates frozen prefix
    const crossFork = await forkInherited(parent.id)
    await kernel.conversations.updateConversation(crossFork.id, { model: 'faux/faux-2' })
    const crossR = await runTurn(crossFork.id, 'other model')
    assert.equal(crossR.model, 'faux/faux-2')
    assert.notEqual(crossR.sectionsSha256, parentR.sectionsSha256)

    // 3. Plugin disable bumps epoch and invalidates frozen prefix
    const epochFork = await forkInherited(parent.id)
    await kernel.plugins.disable('test:epoch-bumper')
    assert.notEqual((await runTurn(epochFork.id, 'after epoch bump')).sectionsSha256, parentR.sectionsSha256)

    // 4. Reset clears cached prefix; subsequent turn builds fresh prefix inherited by next fork
    await kernel.conversations.resetConversation(parent.id)
    kernel.__faux.setResponses([fauxAssistantMessage('post-reset parent ok'), fauxAssistantMessage('post-reset fork ok')])
    const afterResetParent = await runTurn(parent.id, 'after reset parent turn')
    const afterResetReceipt = await runTurn((await forkInherited(parent.id)).id, 'after reset fork turn')
    assert.notEqual(afterResetParent.sectionsSha256, parentR.sectionsSha256)
    assert.equal(afterResetReceipt.sectionsSha256, afterResetParent.sectionsSha256)
  })
})
