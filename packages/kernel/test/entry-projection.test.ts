/**
 * Unit tests for entry-projection (pure functions, zero I/O):
 * pi.system filtering, signature stripping (zero-copy/non-mutating), plaintext & spill-preview
 * truncation, JSON/non-plaintext exemptions, compact detail projection, and pageVisibleEntries.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ConversationEntry } from '@helmx/protocol'
import {
  ARTIFACT_SPILL_PREVIEW_EXEMPT_MAX_CHARS,
  MAX_PUBLIC_ENTRY_BYTES,
  projectCompactDetailEntry,
  projectDetailEntry,
  projectPublicEntry,
  stripEntrySignatures,
  TOOL_RESULT_HEAD_CHARS,
  TOOL_RESULT_TAIL_CHARS,
  TOOL_RESULT_TRUNCATE_THRESHOLD_CHARS,
} from '../src/runtime/entry-projection.js'
import { pageVisibleEntries } from '../src/runtime/conversation-pagination.js'

const toolEntry = (content: unknown, extra: Record<string, unknown> = {}): ConversationEntry => ({
  id: 5,
  kind: 'pi.tool-result',
  model: [{ role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: typeof content === 'string' ? [{ type: 'text', text: content }] : content, ...extra }],
})
const msgOf = (entry: ConversationEntry | undefined) => entry!.model![0] as Record<string, unknown>
const textOf = (msg: Record<string, unknown>) => (msg['content'] as Array<{ text: string }>)[0]!.text

test('filters pi.system, preserves other kinds, and strips model signatures without mutating input', () => {
  assert.equal(projectDetailEntry({ id: 1, kind: 'pi.system', data: { pos: 1 } }), undefined)
  const input: ConversationEntry = { id: 2, kind: 'helmx.input', data: { id: 'i', text: 'hi' } }
  assert.deepEqual(projectDetailEntry(input), input)

  const noSig: ConversationEntry = { id: 1, kind: 'pi.assistant', model: [{ role: 'assistant' }] }
  assert.equal(stripEntrySignatures(noSig), noSig)

  const entry: ConversationEntry = {
    id: 3,
    kind: 'pi.assistant',
    model: [{
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '...', thinkingSignature: 'sig-1' },
        { type: 'text', text: 'hi', textSignature: 'sig-2' },
        { type: 'toolCall', id: 't', name: 'bash', arguments: {}, thoughtSignature: 'sig-3' },
      ],
    }],
    data: { nested: { deep: [{ textSignature: 'sig-4', keep: 1 }] } },
  }
  const frozen = structuredClone(entry)
  const projected = projectDetailEntry(entry)!
  const content = msgOf(projected)['content'] as Array<Record<string, unknown>>
  assert.ok(!('thinkingSignature' in content[0]!) && !('textSignature' in content[1]!) && !('thoughtSignature' in content[2]!) && content[2]!['name'] === 'bash')
  assert.deepEqual((projected.data as { nested: { deep: unknown[] } }).nested.deep[0], { textSignature: 'sig-4', keep: 1 })
  assert.deepEqual(entry, frozen)
})

test('truncates oversized plaintext (keeping head/tail/markers/details) and handles spill, JSON, string, and image rules', () => {
  const head = 'H'.repeat(TOOL_RESULT_HEAD_CHARS)
  const tail = 'T'.repeat(200)
  const text = `${head}${'M'.repeat(3000)}${tail}`
  const msg = msgOf(projectDetailEntry(toolEntry(text)))
  assert.ok(msg['truncated'] === true && msg['totalChars'] === text.length && msg['totalLines'] === text.split('\n').length)
  const out = textOf(msg)
  assert.ok(out.startsWith(head) && out.endsWith(tail) && out.includes('helmx truncate') && out.length < text.length)
  assert.equal(msgOf(projectDetailEntry(toolEntry('x'.repeat(TOOL_RESULT_TRUNCATE_THRESHOLD_CHARS))))['truncated'], undefined)

  // Details pass through intact (including matching signature key names) without exempting plaintext truncation.
  const withDetails = msgOf(projectDetailEntry(toolEntry(`${head}${'M'.repeat(2000)}${'T'.repeat(TOOL_RESULT_TAIL_CHARS)}`, {
    details: { ui: 'meta', thinkingSignature: 'business-value' },
    durationMs: 12,
  })))
  assert.ok(withDetails['truncated'] === true && withDetails['durationMs'] === 12)
  assert.deepEqual(withDetails['details'], { ui: 'meta', thinkingSignature: 'business-value' })

  // Spill previews: short (<=6KiB) exempt; oversized 45KiB bash spill tail truncated preserving [Artifact].
  const spill = `${'S'.repeat(4200)}\n\n...[output truncated; full result of 50000 bytes written to artifact]...\n\n--- trailing summary ---\n${'E'.repeat(200)}\n\n[Artifact] id=0e4f0c8a-1111 name=tool-spill-x.txt size=50000 (read_artifact to inspect/search)`
  assert.ok(spill.length <= ARTIFACT_SPILL_PREVIEW_EXEMPT_MAX_CHARS)
  const spillMsg = msgOf(projectDetailEntry(toolEntry(spill)))
  assert.ok(spillMsg['truncated'] === undefined && textOf(spillMsg) === spill)

  const bashMarker = '[Artifact] id=99887766-abcd name=tool-spill-bash.txt size=90000 (read_artifact to inspect/search; bash: helmx artifacts get 99887766-abcd --output <path>)'
  const bashMsg = msgOf(projectDetailEntry(toolEntry(`${'B'.repeat(45 * 1024)}\n[Output truncated]\n${bashMarker}`)))
  assert.ok(bashMsg['truncated'] === true && textOf(bashMsg).length < 3_000 && textOf(bashMsg).includes(bashMarker))

  // JSON envelopes (with optional [subagent ...] footer) exempt; trailing plaintext truncated.
  const json = JSON.stringify({ ok: true, runId: 'r1', result: 'x'.repeat(4000) })
  for (const [sample, expected] of [
    [json, undefined],
    [`${json}\n[subagent complete: background runId=r1 registered]`, undefined],
    [`${json}\nfollowed by regular text output ${'z'.repeat(4000)}`, true],
  ] as const) {
    const m = msgOf(projectDetailEntry(toolEntry(sample)))
    assert.equal(m['truncated'], expected)
    if (sample === json) assert.equal(textOf(m), json)
  }

  // Raw string content truncates; binary image block replaced without mutating input.
  const strMsg = msgOf(projectDetailEntry({ id: 6, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c', toolName: 'bash', content: 'z'.repeat(4000) }] }))
  assert.ok(strMsg['truncated'] === true && typeof strMsg['content'] === 'string' && strMsg['content'].length < 4000)

  const binary = toolEntry([{ type: 'image', data: 'a'.repeat(4000), mimeType: 'image/png' }], { toolName: 'read' })
  const snap = structuredClone(binary)
  const binProj = projectDetailEntry(binary)!
  assert.ok(binProj !== binary && msgOf(binProj)['truncated'] === true)
  assert.deepEqual(binary, snap)
  assert.deepEqual(msgOf(binProj)['content'], [{ type: 'text', text: '[image: image/png]' }])
})

test('projectCompactDetailEntry strips thinking/details/long bodies while keeping timing/usage/tool names/[Artifact]', () => {
  assert.equal(projectCompactDetailEntry({ id: 1, kind: 'pi.system', data: {} }), undefined)

  const longIn: ConversationEntry = { id: 2, kind: 'helmx.input', data: { id: 'in-1', text: 'U'.repeat(900), origin: 'human' }, model: [{ role: 'user', content: 'U'.repeat(900) }] }
  const inSnap = structuredClone(longIn)
  const inData = projectCompactDetailEntry(longIn)!.data as Record<string, unknown>
  assert.deepEqual(longIn, inSnap)
  assert.equal(projectCompactDetailEntry(longIn)!.model, undefined)
  assert.ok(inData['truncated'] === true && inData['totalChars'] === 900 && (inData['text'] as string).length < 420)

  const assistant: ConversationEntry = {
    id: 3,
    kind: 'pi.assistant',
    model: [{
      role: 'assistant', provider: 'anthropic', model: 'claude-sonnet', timestamp: 1700000001000, durationMs: 2450,
      usage: { input: 100, output: 50, totalTokens: 150 },
      content: [
        { type: 'thinking', thinking: 'T'.repeat(5000), thinkingSignature: 'sig-t' },
        { type: 'text', text: 'A'.repeat(1000), textSignature: 'sig-a' },
        { type: 'toolCall', id: 'call-small', name: 'read', arguments: { path: 'a.ts' }, thoughtSignature: 'sig-c1' },
        { type: 'toolCall', id: 'call-big', name: 'write', arguments: { path: 'big.ts', content: 'C'.repeat(4000) } },
      ],
    }],
  }
  const aSnap = structuredClone(assistant)
  const aMsg = msgOf(projectCompactDetailEntry(assistant))
  assert.deepEqual(assistant, aSnap)
  assert.ok(aMsg['durationMs'] === 2450 && aMsg['timestamp'] === 1700000001000)
  assert.equal(aMsg['provider'], undefined)
  assert.equal(aMsg['model'], undefined)
  assert.deepEqual(aMsg['usage'], { input: 100, output: 50, totalTokens: 150 })
  const blocks = aMsg['content'] as Array<Record<string, unknown>>
  assert.ok(!blocks.some((b) => b['type'] === 'thinking') && blocks[0]!['type'] === 'text' && blocks[0]!['truncated'] === true && blocks[0]!['totalChars'] === 1000)
  assert.deepEqual(blocks[1]!['arguments'], { path: 'a.ts' })
  assert.ok((blocks[2]!['arguments'] as Record<string, unknown>)['_truncated'] === true && ((blocks[2]!['arguments'] as Record<string, unknown>)['_totalChars'] as number) > 4000)

  const marker = '[Artifact] id=art-99 name=tool-spill.txt size=55000 (read_artifact to inspect/search)'
  const toolRes = toolEntry(`${'R'.repeat(3000)}\n${marker}`, { timestamp: 1700000002000, durationMs: 812, isError: false, details: { huge: 'D'.repeat(20000) } })
  const tSnap = structuredClone(toolRes)
  const tMsg = msgOf(projectCompactDetailEntry(toolRes))
  assert.deepEqual(toolRes, tSnap)
  assert.ok(!('details' in tMsg) && tMsg['durationMs'] === 812 && tMsg['timestamp'] === 1700000002000 && tMsg['toolName'] === 'bash' && tMsg['truncated'] === true)
  assert.ok(textOf(tMsg).includes(marker) && textOf(tMsg).length < 500)
})

test('public input keeps attachment and context references within the timeline budget', () => {
  const attachments = [{ id: 'art-1', name: 'shot.jpg', mimeType: 'image/jpeg', size: 415_890 }]
  const references = [{ provider: 'builtin:mentions', kind: 'profile', id: 'path:a.ts', target: 'path:a.ts', label: 'a.ts' }]
  const data = { id: 'in-1', text: '', origin: 'human', attachments, references }
  const entry: ConversationEntry = {
    id: 11, kind: 'helmx.input', data,
    model: [{ role: 'user', content: [{ type: 'text', text: '[Attached Files]' }, { type: 'image', mimeType: 'image/jpeg', data: 'A'.repeat(554_520) }] }],
  }
  assert.deepEqual(projectPublicEntry(entry, 'full'), {
    id: 11, kind: 'helmx.input', data,
    model: [{ role: 'user', content: [{ type: 'text', text: '[Attached Files]' }] }],
  })
  assert.deepEqual(projectPublicEntry(entry, 'compact'), { id: 11, kind: 'helmx.input', data })
  assert.equal((entry.model![0] as { content: Array<{ data: string }> }).content[1]!.data.length, 554_520)

  const text = '字'.repeat(MAX_PUBLIC_ENTRY_BYTES)
  const long = projectPublicEntry({ ...entry, data: { ...data, text, origin: 'agent', quiet: true, meta: { long: text } } })!
  assert.ok(Buffer.byteLength(JSON.stringify(long)) <= MAX_PUBLIC_ENTRY_BYTES)
  const preview = long.data as Record<string, unknown>
  assert.equal(preview['truncated'], true)
  assert.equal(preview['quiet'], true)
  assert.equal(preview['text'], `${text.slice(0, 400)}…`)
  assert.deepEqual(preview['attachments'], attachments)
  assert.deepEqual(preview['references'], references)

  const tooMany = Array.from({ length: 300 }, (_, i) => ({ ...attachments[0]!, id: `art-${i}`, name: '图'.repeat(75) }))
  const channel = { pluginId: 'ext:channel', externalMessageId: 'msg-1', senderName: 'Alice' }
  const overflow = projectPublicEntry({ ...entry, data: { ...data, attachments: tooMany, channel } })!
  assert.ok(Buffer.byteLength(JSON.stringify(overflow)) <= MAX_PUBLIC_ENTRY_BYTES)
  const overflowData = overflow.data as Record<string, unknown>
  assert.equal(overflowData['truncated'], true)
  assert.equal(overflowData['attachments'], undefined)
  assert.deepEqual(overflowData['references'], references)
  assert.deepEqual(overflowData['channel'], channel)

  const largeChannel = { ...channel, senderName: '字'.repeat(MAX_PUBLIC_ENTRY_BYTES) }
  for (const view of ['compact', 'full'] as const) {
    const bounded = projectPublicEntry({ ...entry, data: { ...data, text, channel: largeChannel } }, view)!
    assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= MAX_PUBLIC_ENTRY_BYTES)
    assert.deepEqual((bounded.data as Record<string, unknown>)['channel'], { pluginId: channel.pluginId })
  }
})

test('pageVisibleEntries hides pi.system inside paging loop so limit counts visible entries', async () => {
  const pages = [
    { items: [{ id: 9, kind: 'pi.system' }, { id: 8, kind: 'pi.assistant' }, { id: 7, kind: 'pi.system' }], next: { after: 7 } },
    { items: [{ id: 6, kind: 'pi.tool-result' }, { id: 5, kind: 'helmx.input' }, { id: 4, kind: 'pi.system' }], next: { after: 4 } },
    { items: [{ id: 3, kind: 'pi.assistant' }], next: undefined },
  ]
  let call = 0
  const fauxConv = { entries: async (_opts: unknown, limit: number) => { const p = pages[Math.min(call++, pages.length - 1)]!; return { items: p.items.slice(0, limit) as never, ...(p.next !== undefined ? { next: p.next } : {}) } } }
  const { collected, nextCursor } = await pageVisibleEntries(fauxConv as never, 3, undefined, [])
  assert.deepEqual(collected.map((e) => e.id), [8, 6, 5])
  assert.notEqual(nextCursor, undefined)
})

test('large action arguments keep only routing and a bounded preview, and never promote introspection', () => {
  for (const flags of [{}, { describe: true }, { discover: true }]) {
    const args = { actionId: 'example.offer', input: { text: 'x'.repeat(70000) }, ...flags }
    const entry = projectPublicEntry({ id: 12, kind: 'pi.assistant', model: [{ role: 'assistant', content: [
      { type: 'toolCall', name: 'run_action', id: 'call', arguments: args },
    ] }] })!
    const [call] = msgOf(entry)['content'] as { arguments: Record<string, unknown> }[]
    assert.equal(call!.arguments._truncated, true)
    assert.equal(call!.arguments.actionId, Object.keys(flags).length ? undefined : args.actionId)
    assert.ok(JSON.stringify(entry).length < 1100)
  }
})
