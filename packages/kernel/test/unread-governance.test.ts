/**
 * Conversation unread governance & native spawn shared-primitive integration tests:
 * top-level human vs background helmx subagent unread/status policy, human fork/child,
 * failure/abort unread contracts, and native spawn input/attachment/schema-heal/redaction.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import type { ConversationSummary } from '@helmx/protocol'
import { openTestRuntime, waitForConversationStatus } from './helpers/runtime-fixture.js'
import { collectSettled } from './helpers/conv-fixture.js'

const stateOf = (c: ConversationSummary) => ({ ownedBy: (c as ConversationSummary & { ownedBy?: string }).ownedBy, unread: c.unread, status: c.status, completionSeq: c.completionSeq })

describe('turn settlement unread governance', () => {
  it('top-level human -> unread/done; autonomous subagent -> !unread/idle with matching turn_settled and list filters', async (t) => {
    const k = await openTestRuntime(t)
    const settled = await collectSettled(k)
    k.__faux.setResponses([fauxAssistantMessage('subagent answer'), fauxAssistantMessage('top-level answer')])

    assert.ok((await k.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: 'subtask' })) !== undefined)
    const child = k.conversations.listConversations().find((c) => c.parentConversationId === 1)!
    await k.conversations.waitForIdle(child.id)

    const fresh = k.conversations.getConversation(child.id)
    assert.deepEqual(stateOf(fresh), { ownedBy: 'helmx', unread: false, status: 'idle', completionSeq: 1 })
    assert.equal(fresh.parentConversationId, 1)

    const cs = settled.find((p) => p.conversation.id === child.id)!
    assert.deepEqual([cs.outcome, cs.conversation.unread, cs.conversation.status, k.conversations.getConversation(1).unread], ['completed', false, 'idle', false])
    assert.ok(k.conversations.listConversations().some((c) => c.id === child.id))
    assert.ok(k.conversations.listConversations({ topLevelOnly: true }).every((c) => c.parentConversationId === undefined))
    assert.deepEqual(k.conversations.listConversations({ parentConversationId: 1 }).map((c) => c.id), [child.id])

    await k.conversations.submitInput(1, 'top-level question')
    await k.conversations.waitForIdle(1)
    assert.deepEqual(stateOf(k.conversations.getConversation(1)), { ownedBy: 'human', unread: true, status: 'done', completionSeq: 1 })
  })

  it('human peer fork and human-owned child conversation still mark unread=true / done', async (t) => {
    const k = await openTestRuntime(t)
    k.__faux.setResponses([fauxAssistantMessage('original'), fauxAssistantMessage('post-fork'), fauxAssistantMessage('human child')])
    await k.conversations.submitInput(1, 'original question')
    await k.conversations.waitForIdle(1)
    const entryId = Number((await k.conversations.getConversationDetail(1)).entries[0]!.id)

    const forked = await k.conversations.forkConversation(1, { entryId })
    assert.equal(forked.parentConversationId, undefined)
    await k.conversations.submitInput(forked.id, 'post-fork question')
    await k.conversations.waitForIdle(forked.id)
    const fState = stateOf(k.conversations.getConversation(forked.id))
    assert.ok(fState.ownedBy !== 'helmx' && String(fState.ownedBy) !== 'bot' && fState.unread === true && fState.status === 'done')

    const humanChild = await k.conversations.forkConversation(1, { entryId, parentConversationId: 1 })
    assert.equal(humanChild.parentConversationId, 1)
    await k.conversations.submitInput(humanChild.id, 'human child question')
    await k.conversations.waitForIdle(humanChild.id)
    assert.deepEqual(stateOf(k.conversations.getConversation(humanChild.id)), { ownedBy: 'human', unread: true, status: 'done', completionSeq: 1 })
  })

  it('failure -> unread=false / error; abort -> unread=false / idle', async (t) => {
    const k = await openTestRuntime(t)
    k.__faux.setResponses([fauxAssistantMessage('x', { errorMessage: 'boom', stopReason: 'error' })])
    await k.conversations.submitInput(1, 'trigger failure')
    await k.conversations.waitForIdle(1).catch(() => {})
    assert.deepEqual([k.conversations.getConversation(1).status, k.conversations.getConversation(1).unread], ['error', false])

    const c2 = await k.conversations.createConversation({ title: 'abort' })
    k.__faux.setResponses([fauxAssistantMessage([fauxToolCall('bash', { command: 'sleep 5 && echo done' })], { stopReason: 'toolUse' }), fauxAssistantMessage('unneeded')])
    void k.conversations.submitInput(c2.id, 'question to be aborted').catch(() => {})
    await waitForConversationStatus(k, c2.id, 'working')
    await k.conversations.abortConversation(c2.id)
    await k.conversations.waitForIdle(c2.id).catch(() => {})
    assert.deepEqual([k.conversations.getConversation(c2.id).status, k.conversations.getConversation(c2.id).unread], ['idle', false])
  })

  it('native spawn persists helmx.input (origin=agent), bypasses input hooks, supports attachments, schema-heal, and redaction', async (t) => {
    const k = await openTestRuntime(t)
    const settled = await collectSettled(k)
    const inputHookCalls: Array<{ conversationId: number; text: string }> = []
    await k.plugins.register({
      id: 'test:input-hook-sentinel',
      definePlugin(ctx) {
        ctx.hook.onInput((p) => { inputHookCalls.push({ conversationId: p.conversationId, text: p.input.text }); return { action: 'block', reason: 'must never intercept spawn' } })
      },
    })

    const secretVal = 'sk-spawn-secret-value-42'
    k.stash.addRedaction(secretVal)
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const pngMeta = await k.artifacts.writeUploaded(1, { name: 'diagram.png', mimeType: 'image/png', bytes: pngBytes })

    const seenContents: unknown[] = []
    const recordUser = (ctx: { messages: ReadonlyArray<{ role: string; content?: unknown }> }) => seenContents.push(ctx.messages.filter((m) => m.role === 'user').at(-1)?.content)
    k.__faux.setResponses([
      (ctx) => { recordUser(ctx); return fauxAssistantMessage(`not json yet ${secretVal}`) },
      (ctx) => { recordUser(ctx); return fauxAssistantMessage(JSON.stringify({ ok: true, note: `done ${secretVal}` })) },
    ])

    let childId = 0
    const parsed = (await k.agentSpawn.spawnAgent({
      parentConversationId: 1,
      prompt: `inspect image with ${secretVal}`,
      attachments: [pngMeta.id],
      requestId: 'req-spawn-img-schema',
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, note: { type: 'string' } }, required: ['ok', 'note'], additionalProperties: false },
      onResolved: (info) => { childId = info.conversationId ?? 0 },
    })) as { ok: boolean; note: string }

    assert.ok(childId > 0)
    await k.conversations.waitForIdle(childId)
    assert.deepEqual(inputHookCalls, [])

    const firstContent = seenContents[0] as Array<{ type: string; text?: string; data?: string; mimeType?: string }>
    assert.ok(Array.isArray(firstContent))
    const textBlock = firstContent.find((b) => b.type === 'text')!.text!
    assert.ok(textBlock.includes('[Attached Files]') && textBlock.includes('<structured_output_contract>') && textBlock.indexOf('[Attached Files]') < textBlock.indexOf('<structured_output_contract>') && !textBlock.includes(secretVal))
    const imgBlock = firstContent.find((b) => b.type === 'image')
    assert.deepEqual([imgBlock?.mimeType, imgBlock?.data], ['image/png', Buffer.from(pngBytes).toString('base64')])
    assert.ok(parsed.ok === true && !parsed.note.includes(secretVal))

    const detail = await k.conversations.getConversationDetail(childId, { limit: 100 })
    assert.equal(detail.entries.filter((e) => e.kind === 'pi.user').length, 0)
    const inputs = detail.entries.filter((e) => e.kind === 'helmx.input')
    assert.equal(inputs.length, 2)
    const d0 = inputs[0]!.data as { id?: string; text?: string; origin?: string; attachments?: Array<Record<string, unknown>> }
    const d1 = inputs[1]!.data as { id?: string; origin?: string }
    assert.deepEqual([d0.id, d0.origin, d1.id, d1.origin], ['req-spawn-img-schema', 'agent', 'req-spawn-img-schema:schema-heal', 'agent'])
    assert.ok(d0.text && !d0.text.includes(secretVal))
    assert.deepEqual(d0.attachments?.map((a) => ({ id: a['id'], name: a['name'], mimeType: a['mimeType'], size: a['size'] })), [{ id: pngMeta.id, name: 'diagram.png', mimeType: 'image/png', size: pngBytes.byteLength }])

    const childSettled = settled.filter((p) => p.conversation.id === childId)
    assert.equal(childSettled.length, 2)
    assert.deepEqual([childSettled[0]!.outcome, childSettled[0]!.conversation.unread, childSettled[0]!.conversation.status], ['completed', false, 'idle'])
    assert.deepEqual(childSettled[0]!.inputs.map((i) => ({ id: i.id, origin: i.origin })), [{ id: 'req-spawn-img-schema', origin: 'agent' }])
    assert.ok(!childSettled[0]!.inputs[0]!.text.includes(secretVal))
    assert.deepEqual(childSettled[1]!.inputs.map((i) => ({ id: i.id, origin: i.origin })), [{ id: 'req-spawn-img-schema:schema-heal', origin: 'agent' }])
  })
})
