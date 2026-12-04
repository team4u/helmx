/**
 * Kernel turn context receipt (`buildTurnContextEvent`, `EventHub.dispatchTransientTurnContext`,
 * and `KernelRuntime` + `HookBridge` integration) tests:
 * - Delivered SDK tools only (name/description/parameters; ignores internal schemas);
 * - Order-sensitive sections digest and warn tone for `*.assets-missing` / `*-unavailable`;
 * - Image blocks count as 4800 chars, matching `context-usage.ts`;
 * - Secret redaction occurs before SHA-256 hashing and tool/section naming;
 * - Transient dispatch never advances `EventHub.seq`, never broadcasts SSE, and rejects `ctx.host.emitEvent`;
 * - Real `KernelRuntime` emits `conversation.turn_context` even when zero `before_turn` hooks mutate messages.
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import type { Message } from '@earendil-works/pi-ai'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import type { ConversationTurnContextEvent, HelmxEventFrame } from '@helmx/protocol'
import { HelmxError } from '@helmx/protocol'
import { estimateTokens } from '../src/runtime/context-usage.js'
import { EventHub } from '../src/runtime/events.js'
import { buildTurnContextEvent } from '../src/runtime/turn-context-receipt.js'
import { makeFauxModels, cleanupDir, makeTempDir } from './helpers.js'
import { createEnvFabric } from '@helmx/envfabric'
import { createPlatform } from '@helmx/platform'
import { KernelRuntime } from '../src/runtime/index.js'
import { openRuntime } from './helpers/runtime-fixture.js'

let root: string

before(async () => {
  root = await makeTempDir('helmx-turn-context-receipt-')
}, { timeout: 60_000 })

after(async () => {
  await cleanupDir(root)
}, { timeout: 60_000 })

describe('buildTurnContextEvent', { timeout: 60_000 }, () => {
  it('measures only delivered SDK tools (ignoring internal schemas), respects section ordering, flags warn sections, counts images as 4800 chars, and redacts before hashing', { timeout: 60_000 }, () => {
    const secret = 'sk-super-secret-value-12345'
    const redact = (text: string): string => text.replaceAll(secret, '[REDACTED]')

    const schema = { type: 'object', properties: { q: { type: 'string' } } }
    const messagesA = [
      {
        role: 'system',
        content: 'base header',
        sections: {
          'profile.system': `hello ${secret}`,
          'profile.assets-missing': 'SYSTEM.md missing',
          'profile.agents-unavailable': 'AGENTS offline',
        },
        toolsAdded: [
          {
            name: 'read',
            description: 'Read a file',
            parameters: schema,
            // Non-delivered internal metadata that must NEVER enter toolsChars / toolsSha256
            structuredOutputSchema: { type: 'object', properties: { enormous: { type: 'string' } } },
            presentationMetaSchema: { type: 'object', properties: { meta: { type: 'string' } } },
          },
        ],
        timestamp: 1,
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look at this' },
          { type: 'image', data: 'base64...', mimeType: 'image/png' },
        ],
        timestamp: 2,
      },
    ] as unknown as readonly Message[]

    const eventA = buildTurnContextEvent({
      conversationId: 3,
      taskId: 9,
      attempt: 2,
      model: 'openai/gpt-5',
      at: 5000,
      finalMessages: messagesA,
      redact,
    })

    // Delivered tools exclude structuredOutputSchema/presentationMetaSchema
    const expectedToolsJson = JSON.stringify([{ name: 'read', description: 'Read a file', parameters: schema }])
    assert.equal(eventA.toolCount, 1)
    assert.deepEqual(eventA.toolNames, ['read'])
    assert.equal(eventA.toolsChars, expectedToolsJson.length)

    // Warn tone applied to missing/unavailable sections
    assert.equal(eventA.sections[0]!.tone, undefined)
    assert.equal(eventA.sections[1]!.tone, 'warn')
    assert.equal(eventA.sections[2]!.tone, 'warn')

    // History chars & tokens count image block as 4800 chars, matching estimateTokens
    const expectedHistoryTokens = estimateTokens(messagesA[1]!)
    assert.equal(eventA.historyMessageCount, 1)
    assert.equal(eventA.historyChars, 'look at this'.length + 4800)
    assert.equal(eventA.historyEstimatedTokens, expectedHistoryTokens)

    // Redaction affects section hash identically to pre-redacted content
    const eventPreRedacted = buildTurnContextEvent({
      conversationId: 3,
      taskId: 9,
      attempt: 2,
      model: 'openai/gpt-5',
      at: 5000,
      finalMessages: [
        {
          ...(messagesA[0] as unknown as Record<string, unknown>),
          sections: {
            'profile.system': 'hello [REDACTED]',
            'profile.assets-missing': 'SYSTEM.md missing',
            'profile.agents-unavailable': 'AGENTS offline',
          },
        } as unknown as Message,
        messagesA[1]!,
      ],
      redact,
    })
    assert.equal(eventA.sections[0]!.sha256, eventPreRedacted.sections[0]!.sha256)
    assert.equal(eventA.prefixSha256, eventPreRedacted.prefixSha256)

    // Reordering sections changes sectionsSha256 and prefixSha256
    const eventReordered = buildTurnContextEvent({
      conversationId: 3,
      taskId: 9,
      attempt: 2,
      model: 'openai/gpt-5',
      at: 5000,
      finalMessages: [
        {
          ...(messagesA[0] as unknown as Record<string, unknown>),
          sections: {
            'profile.assets-missing': 'SYSTEM.md missing',
            'profile.system': `hello ${secret}`,
            'profile.agents-unavailable': 'AGENTS offline',
          },
        } as unknown as Message,
        messagesA[1]!,
      ],
      redact,
    })
    assert.notEqual(eventReordered.sectionsSha256, eventA.sectionsSha256)
    assert.notEqual(eventReordered.prefixSha256, eventA.prefixSha256)
  })
})

describe('EventHub.dispatchTransientTurnContext', { timeout: 60_000 }, () => {
  it('delivers internally with seq=0 and zero SSE broadcast, while EventHub.publish rejects conversation.turn_context', { timeout: 60_000 }, () => {
    const hub = new EventHub({
      initialSeq: 0,
      snapshot: () => ({ seq: 0, conversations: [], pendingAsks: [], plugins: [], ui: [], pluginDocs: [] }),
    })
    const durable: HelmxEventFrame[] = []
    const internal: unknown[] = []
    hub.subscribe((f) => durable.push(f))
    hub.setHostDispatcher((ev) => {
      internal.push(ev)
    })

    const sample: ConversationTurnContextEvent = {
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
    }

    assert.throws(() => hub.publish('conversation.turn_context', sample), HelmxError)
    hub.dispatchTransientTurnContext(sample)

    assert.equal(hub.seq, 0)
    assert.equal(durable.length, 0)
    assert.equal(internal.length, 1)
    assert.deepEqual(internal[0], sample)
    hub.close()
  })
})

describe('KernelRuntime real conversation.turn_context integration', { timeout: 60_000 }, () => {
  it('emits conversation.turn_context even with no mutating hooks, keeps SSE clean, and rejects plugin emitEvent spoofing', { timeout: 60_000 }, async () => {
    const dir = join(root, 'kernel-turn-context-e2e')
    const kernel = await openRuntime(dir, { model: 'faux/faux-1' })
    const received: ConversationTurnContextEvent[] = []
    const sseFrames: HelmxEventFrame[] = []
    const unsubSse = kernel.events.subscribe((f) => sseFrames.push(f))

    try {
      let spoofError: unknown
      await kernel.plugins.register({
        id: 'test:turn-context-observer',
        definePlugin(ctx) {
          ctx.host.onEvent('conversation.turn_context', (ev) => {
            received.push(ev)
          })
          try {
            ctx.host.emitEvent('conversation.turn_context', {
              type: 'conversation.turn_context',
              conversationId: 1,
              taskId: 1,
              attempt: 1,
              model: 'fake',
              at: 1,
              baseSystemChars: 1,
              baseSystemSha256: 'a'.repeat(64),
              sections: [],
              sectionsChars: 0,
              sectionsSha256: 'b'.repeat(64),
              toolCount: 0,
              toolNames: [],
              toolsChars: 0,
              toolsSha256: 'c'.repeat(64),
              prefixSha256: 'd'.repeat(64),
              historyMessageCount: 0,
              historyChars: 0,
              historyEstimatedTokens: 0,
              totalEstimatedTokens: 1,
            } as never)
          } catch (err) {
            spoofError = err
          }
        },
      })

      assert.ok(spoofError instanceof HelmxError && spoofError.code === 'invalid_event')

      const conv = await kernel.conversations.createConversation({ title: 'turn context e2e' })
      kernel.__faux.setResponses([
        fauxAssistantMessage('first answer'),
        fauxAssistantMessage('second answer'),
      ])

      await kernel.conversations.submitInput(conv.id, 'turn one')
      await kernel.conversations.waitForIdle(conv.id)
      await kernel.conversations.submitInput(conv.id, 'turn two')
      await kernel.conversations.waitForIdle(conv.id)

      assert.equal(received.length, 2, 'must emit once per model request even with no hook mutations')
      const [first, second] = received as [ConversationTurnContextEvent, ConversationTurnContextEvent]
      assert.equal(first.conversationId, conv.id)
      assert.equal(first.model, 'faux/faux-1')
      assert.ok(first.toolCount > 0)
      assert.equal(first.historyMessageCount, 1)
      assert.equal(second.historyMessageCount, 3)
      assert.equal(second.prefixSha256, first.prefixSha256, 'identical setup should preserve prefixSha256 across turns')
      assert.ok(second.totalEstimatedTokens >= first.totalEstimatedTokens)
      assert.equal(
        sseFrames.some((f) => f.event.type === 'conversation.turn_context'),
        false,
        'conversation.turn_context must never broadcast on SSE',
      )
    } finally {
      unsubSse()
      await kernel.close()
    }
  })

  it('inheritPromptPrefix freezes converged parent prefix for same-model forks and falls back on model or plugin epoch change', { timeout: 60_000 }, async () => {
    const dir = join(root, 'kernel-inherit-prefix')
    const { models, faux } = makeFauxModels({
      models: [{ id: 'faux-1' }, { id: 'faux-2' }],
    })
    const kernel = await KernelRuntime.open({
      execution: (ports) => createEnvFabric(ports),
      platform: createPlatform,
      dataDir: dir,
      cwd: dir,
      model: 'faux/faux-1',
      models,
    })

    const eventsByConv = new Map<number, ConversationTurnContextEvent[]>()
    let dynamicCounter = 0

    try {
      await kernel.plugins.register({
        id: 'test:prefix-hooks',
        definePlugin(ctx) {
          ctx.hook.onBeforeTurn((turn) => {
            dynamicCounter += 1
            return {
              action: 'transform',
              value: {
                ...turn,
                sections: [
                  ...turn.sections,
                  { id: 'test:ephemeral', text: `dynamic-nonce-${dynamicCounter}` },
                ],
              },
            }
          })
          ctx.host.onEvent('conversation.turn_context', (ev) => {
            const list = eventsByConv.get(ev.conversationId) ?? []
            list.push(ev)
            eventsByConv.set(ev.conversationId, list)
          })
        },
      })
      await kernel.plugins.register({
        id: 'test:epoch-bumper',
        definePlugin() {},
      })

      faux.setResponses([
        fauxAssistantMessage('parent ok'),
        fauxAssistantMessage('same-model fork ok'),
        fauxAssistantMessage('cross-model fork ok'),
        fauxAssistantMessage('post-disable fork ok'),
        fauxAssistantMessage('post-reset ok'),
      ])

      const parent = await kernel.conversations.createConversation({ title: 'parent' })
      await kernel.conversations.submitInput(parent.id, 'hello parent')
      await kernel.conversations.waitForIdle(parent.id)
      const parentReceipt = eventsByConv.get(parent.id)!.at(-1)!
      assert.ok(parentReceipt.sections.some((s) => s.id === 'test:ephemeral'))

      // 1. Same-model fork with inheritPromptPrefix freezes the exact parent prefix (bypasses dynamicCounter bump)
      const sameModelFork = await kernel.conversations.forkConversation(parent.id, {
        ownedBy: 'helmx',
        inheritPromptPrefix: true,
      })
      await kernel.conversations.submitInput(sameModelFork.id, 'side question')
      await kernel.conversations.waitForIdle(sameModelFork.id)
      const sameModelReceipt = eventsByConv.get(sameModelFork.id)!.at(-1)!
      assert.equal(sameModelReceipt.prefixSha256, parentReceipt.prefixSha256)
      assert.equal(sameModelReceipt.sectionsSha256, parentReceipt.sectionsSha256)
      assert.equal(sameModelReceipt.toolsSha256, parentReceipt.toolsSha256)

      // 2. Different model invalidates frozen prefix and runs live hooks cleanly
      const crossModelFork = await kernel.conversations.forkConversation(parent.id, {
        ownedBy: 'helmx',
        inheritPromptPrefix: true,
      })
      await kernel.conversations.updateConversation(crossModelFork.id, { model: 'faux/faux-2' })
      await kernel.conversations.submitInput(crossModelFork.id, 'other model')
      await kernel.conversations.waitForIdle(crossModelFork.id)
      const crossModelReceipt = eventsByConv.get(crossModelFork.id)!.at(-1)!
      assert.equal(crossModelReceipt.model, 'faux/faux-2')
      assert.notEqual(crossModelReceipt.sectionsSha256, parentReceipt.sectionsSha256)

      // 3. Plugin disable bumps pluginPrefixEpoch -> stale frozen prefix falls back to live hooks
      const epochFork = await kernel.conversations.forkConversation(parent.id, {
        ownedBy: 'helmx',
        inheritPromptPrefix: true,
      })
      await kernel.plugins.disable('test:epoch-bumper')
      await kernel.conversations.submitInput(epochFork.id, 'after epoch bump')
      await kernel.conversations.waitForIdle(epochFork.id)
      const epochReceipt = eventsByConv.get(epochFork.id)!.at(-1)!
      assert.notEqual(epochReceipt.sectionsSha256, parentReceipt.sectionsSha256)

      // 4. Context reset clears cached prefix -> submitting one new turn after reset builds a fresh prefix for subsequent fork
      await kernel.conversations.resetConversation(parent.id)
      faux.setResponses([
        fauxAssistantMessage('post-reset parent ok'),
        fauxAssistantMessage('post-reset fork ok'),
      ])
      await kernel.conversations.submitInput(parent.id, 'after reset parent turn')
      await kernel.conversations.waitForIdle(parent.id)
      const afterResetParentReceipt = eventsByConv.get(parent.id)!.at(-1)!
      const afterResetFork = await kernel.conversations.forkConversation(parent.id, {
        ownedBy: 'helmx',
        inheritPromptPrefix: true,
      })
      await kernel.conversations.submitInput(afterResetFork.id, 'after reset fork turn')
      await kernel.conversations.waitForIdle(afterResetFork.id)
      const afterResetReceipt = eventsByConv.get(afterResetFork.id)!.at(-1)!
      assert.notEqual(afterResetParentReceipt.sectionsSha256, parentReceipt.sectionsSha256)
      assert.equal(afterResetReceipt.sectionsSha256, afterResetParentReceipt.sectionsSha256)
    } finally {
      await kernel.close()
    }
  })
})
