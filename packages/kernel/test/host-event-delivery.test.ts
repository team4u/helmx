/**
 * Single-delivery regression tests for host events (real KernelRuntime + faux provider):
 * public broadcast awaitability, `plugin.changed` resilience, `EventHub.close()` detach,
 * 1-to-1 real commits, SSE signature/toolResult projection, `broadcast: false`, and non-blocking error isolation.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { withTimeout } from '@helmx/test-kit'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import type { ConversationEntry, HelmxEventFrame } from '@helmx/protocol'
import { EventHub } from '../src/runtime/events.js'
import type { KernelRuntime } from '../src/runtime/index.js'
import { deferred, waitFor, type CleanupRegistrar } from './helpers.js'
import { makeConversation } from './helpers/plugin-fixture.js'
import { openTestRuntime } from './helpers/runtime-fixture.js'

const tick = () => new Promise<void>((r) => setImmediate(r))
const openKernel = (t: CleanupRegistrar, name: string) =>
  openTestRuntime(t, { prefix: `helmx-host-event-${name}-`, autoResume: false })

function captureEntries(kernel: KernelRuntime) {
  const internalEntries: ConversationEntry[] = []
  const sseEntries: ConversationEntry[] = []
  const release = kernel.onEvent('conversation.entry', (raw) => {
    const entry = (raw as { entry?: ConversationEntry }).entry
    if (entry !== undefined) internalEntries.push(entry)
  })
  kernel.events.subscribe((frame) => {
    if (frame.event.type !== 'conversation.entry') return
    const entry = (frame.event as { entry?: ConversationEntry }).entry
    if (entry !== undefined) sseEntries.push(entry)
  })
  return { internalEntries, sseEntries, release }
}

describe('host event single-delivery contract', () => {
  it('public broadcast emitHostEvent(conversation.entry): fires internal once with envelope, Promise waits for async listeners, SSE emits once', async (t) => {
    const kernel = await openKernel(t, 'public-emit')
    const gate = deferred()
    t.onTestFinished(() => gate.resolve())
    let entered = 0
    let completed = 0
    await kernel.plugins.register({
      id: 'test:entry-listener',
      definePlugin(ctx) {
        ctx.host.onEvent('conversation.entry', async (raw) => {
          assert.ok((raw as { entry?: { id?: string } }).entry?.id !== undefined)
          entered += 1
          await gate.promise
          completed += 1
        })
      },
    })
    const frames: HelmxEventFrame[] = []
    kernel.events.subscribe((frame) => { if (frame.event.type === 'conversation.entry') frames.push(frame) })

    let settled = false
    const emit = kernel.emitHostEvent('conversation.entry', {
      conversationId: 1,
      entry: { id: 'manual-e1', kind: 'helmx.note', createdAt: 1, data: { n: 1 } },
    })
    assert.ok(emit instanceof Promise)
    void emit.then(() => { settled = true })

    await tick(); await tick()
    assert.equal(entered, 1)
    assert.equal(completed, 0)
    assert.equal(settled, false)

    gate.resolve()
    await emit
    assert.equal(completed, 1)
    assert.equal(entered, 1)
    assert.equal(frames.filter((f) => {
      const ev = f.event as { conversationId?: number; entry?: { id?: string } }
      return ev.conversationId === 1 && ev.entry?.id === 'manual-e1'
    }).length, 1)
  })

  it('plugin.changed awaits async listeners, still emits on refreshPluginTools throw, and EventHub.close detaches host dispatcher', async (t) => {
    const kernel = await openKernel(t, 'plugin-changed')
    const gate = deferred()
    const entered = deferred()
    t.onTestFinished(() => gate.resolve())
    let calls = 0
    let settled = false

    await kernel.plugins.register({ id: 'test:lifecycle-event', definePlugin() {} })
    const plugin = kernel.plugins.list().find((item) => item.id === 'test:lifecycle-event')!
    const release = kernel.onEvent('plugin.changed', async () => { calls++; entered.resolve(); await gate.promise })
    t.onTestFinished(() => release())

    const published = kernel.emitHostEvent('plugin.changed', { plugin, ui: [] })
    assert.ok(published instanceof Promise)
    void published.then(() => { settled = true })
    await entered.promise
    await tick()
    assert.equal(settled, false)
    assert.equal(calls, 1)
    gate.resolve()
    await published
    assert.equal(settled, true)

    ;(kernel as unknown as { refreshPluginTools: () => void }).refreshPluginTools = () => { throw new Error('tool hot-reload failed') }
    const seen: string[] = []
    kernel.events.subscribe((f) => { if ((f.event as { type: string }).type === 'plugin.changed') seen.push('plugin.changed') })
    kernel.emitHostEvent('plugin.changed', { plugin: { id: 'test:hot', version: '1.0.0', enabled: true } })
    assert.equal(seen.length, 1)

    const hub = new EventHub({
      initialSeq: 0,
      snapshot: () => ({ seq: 0, conversations: [], pendingAsks: [], plugins: [], ui: [], pluginDocs: [] }),
      persistSeq: () => {},
    })
    let delivered = 0
    hub.setHostDispatcher(() => { delivered++ })
    hub.publish('test:before-close', {})
    assert.equal(delivered, 1)
    hub.close()
    hub.publish('test:after-close', {})
    assert.equal(delivered, 1)
  })

  it('kernel-generated events align 1-to-1 and SSE projects signatures & oversized toolResult while internal keeps raw', async (t) => {
    const kernel = await openKernel(t, 'auto-and-projection')
    const { internalEntries, sseEntries, release } = captureEntries(kernel)

    kernel.__faux.setResponses([fauxAssistantMessage('answer one'), fauxAssistantMessage('answer two')])
    await kernel.conversations.submitInput(1, 'first question')
    await kernel.conversations.waitForIdle(1)
    await kernel.conversations.submitInput(1, 'second question')
    await kernel.conversations.waitForIdle(1)
    await waitFor(() => internalEntries.filter((e) => e.kind === 'pi.assistant').length >= 2)

    assert.ok(internalEntries.length >= 2)
    assert.equal(sseEntries.some((e) => e.kind === 'pi.system'), false)
    assert.deepEqual([...internalEntries.filter((e) => e.kind !== 'pi.system').map((e) => e.id)].sort(), [...sseEntries.map((e) => e.id)].sort())
    assert.equal(new Set(internalEntries.map((e) => e.id)).size, internalEntries.length)
    if (internalEntries.some((e) => e.kind === 'pi.system')) assert.ok(internalEntries.length > sseEntries.length)

    // Signature stripping & oversized toolResult truncation on SSE while internal stays raw
    const markerOutput = 'X'.repeat(2200)
    kernel.__faux.setResponses([
      fauxAssistantMessage([
        { type: 'thinking', thinking: 'planning', thinkingSignature: 'sig-thinking-1' } as never,
        { type: 'text', text: 'running tool', textSignature: 'sig-text-1' } as never,
        { ...fauxToolCall('bash', { command: `node -e "process.stdout.write('${markerOutput}')"` }), thoughtSignature: 'sig-thought-1' } as never,
      ], { stopReason: 'toolUse' }),
      fauxAssistantMessage('done'),
    ])
    await kernel.conversations.submitInput(1, 'run projection test')
    await kernel.conversations.waitForIdle(1)
    await waitFor(() =>
      internalEntries.some((e) => e.kind === 'pi.tool-result') &&
      sseEntries.some((e) => e.kind === 'pi.tool-result') &&
      sseEntries.filter((e) => e.kind === 'pi.assistant').length >= 4,
    )
    release()

    assert.equal(sseEntries.some((e) => e.kind === 'pi.system'), false)
    const iAsst = internalEntries.find((e) => e.kind === 'pi.assistant' && ((e.model?.[0] as { content?: Array<{ type?: string }> } | undefined)?.content?.some((b) => b.type === 'thinking') ?? false))!
    const sAsst = sseEntries.find((e) => e.id === iAsst.id)!
    const iBlocks = (iAsst.model![0] as { content: Array<Record<string, unknown>> }).content
    const sBlocks = (sAsst.model![0] as { content: Array<Record<string, unknown>> }).content
    for (const [idx, key, val] of [[0, 'thinkingSignature', 'sig-thinking-1'], [1, 'textSignature', 'sig-text-1'], [2, 'thoughtSignature', 'sig-thought-1']] as const) {
      assert.equal(iBlocks[idx]?.[key], val)
      assert.equal(key in (sBlocks[idx] ?? {}), false)
    }

    const iTool = internalEntries.find((e) => e.kind === 'pi.tool-result')!
    const sTool = sseEntries.find((e) => e.id === iTool.id)!
    const iMsg = iTool.model![0] as { content: Array<{ text?: string }>; truncated?: boolean }
    const sMsg = sTool.model![0] as { content: Array<{ text?: string }>; truncated?: boolean; totalChars?: number; totalLines?: number }
    const iText = iMsg.content.map((c) => c.text ?? '').join('')
    const sText = sMsg.content.map((c) => c.text ?? '').join('')
    assert.equal(iMsg.truncated, undefined)
    assert.ok(iText.includes(markerOutput))
    assert.equal(sMsg.truncated, true)
    assert.ok((sMsg.totalChars ?? 0) >= 2200 && (sMsg.totalLines ?? 0) >= 1 && sText.length < iText.length)
  })

  it('broadcast:false skips SSE without advancing seq; auto-events are non-blocking and isolate listener throws', async (t) => {
    const kernel = await openKernel(t, 'private-and-isolation')
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    t.onTestFinished(() => { process.off('unhandledRejection', onUnhandled) })

    // 1. broadcast:false skips SSE without advancing seq and invokes internal listener once
    const received: unknown[] = []
    await kernel.plugins.register({
      id: 'test:private-listener',
      definePlugin(ctx) { ctx.host.onEvent('conversation.upsert', (raw) => { received.push(raw) }) },
    })
    const frames: HelmxEventFrame[] = []
    kernel.events.subscribe((frame) => frames.push(frame))
    const seqBefore = kernel.events.seq
    await kernel.emitHostEvent('conversation.upsert', makeConversation(1, { title: 't', profileId: 'assistant', stateChangeSeq: 99, createdAt: 1, updatedAt: 1 }), { broadcast: false })
    assert.equal(received.length, 1)
    assert.equal((received[0] as { id?: number }).id, 1)
    assert.equal(kernel.events.seq, seqBefore)
    assert.equal(frames.filter((f) => f.event.type === 'conversation.upsert').length, 0)

    // 2. Non-blocking auto-events + fire-and-forget listener isolation
    const gate = deferred()
    t.onTestFinished(() => gate.resolve())
    let slowEntered = 0
    await kernel.plugins.register({
      id: 'test:slow-listener',
      definePlugin(ctx) {
        ctx.host.onEvent('conversation.entry', async () => { slowEntered += 1; await gate.promise })
        ctx.host.onEvent('conversation.entry', async () => { throw new Error('listener exploded') })
      },
    })
    kernel.__faux.setResponses([fauxAssistantMessage('answer')])
    const submitted = kernel.conversations.submitInput(1, 'prompt under slow listener')
    await waitFor(() => slowEntered >= 1, 5_000)
    await withTimeout(kernel.conversations.waitForIdle(1), 5_000, 'slow listener must not block turn progression')
    await submitted
    gate.resolve()

    let secondRan = false
    kernel.onEvent('test:probe', async () => { throw new Error('a listener failed') })
    kernel.onEvent('test:probe', async () => { secondRan = true })
    void kernel.emitHostEvent('test:probe', { a: 1 })
    await tick()
    await kernel.emitHostEvent('test:probe', { a: 2 })
    assert.equal(secondRan, true)
    assert.equal(unhandled.length, 0)
  })
})
