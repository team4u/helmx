/**
 * Unit tests for entry-projection (pure functions, zero I/O):
 * - filters pi.system; strips signatures (nested objects/arrays/shared references never mutate input);
 * - safe plaintext tool-result truncation: keeps head/tail, adds message-level truncated/totalChars/
 *   totalLines markers, preserves trailing `[Artifact] id=...` tags, passes `details` through without
 *   exempting content truncation;
 * - exemptions: parseable JSON envelopes (subagent/SubagentWorkflow structured results), within
 *   threshold, or non-plaintext content;
 * - pageVisibleEntries: treats pi.system as invisible inside paging loop so limit counts visible items.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ConversationEntry } from '@helmx/protocol'
import {
  ARTIFACT_SPILL_PREVIEW_EXEMPT_MAX_CHARS,
  projectCompactDetailEntry,
  projectDetailEntry,
  stripEntrySignatures,
  TOOL_RESULT_HEAD_CHARS,
  TOOL_RESULT_TAIL_CHARS,
  TOOL_RESULT_TRUNCATE_THRESHOLD_CHARS,
} from '../src/runtime/entry-projection.js'
import { pageVisibleEntries } from '../src/runtime/conversation-pagination.js'

function toolResultEntry(text: string, extra: Record<string, unknown> = {}): ConversationEntry {
  return {
    id: '5',
    kind: 'pi.tool-result',
    model: [
      {
        role: 'toolResult',
        toolCallId: 'c1',
        toolName: 'bash',
        content: [{ type: 'text', text }],
        ...extra,
      },
    ],
  }
}

test('filters pi.system and passes other kinds through intact', { timeout: 60_000 }, () => {
  const system: ConversationEntry = { id: '1', kind: 'pi.system', data: { pos: 1 } }
  assert.equal(projectDetailEntry(system), undefined)
  const input: ConversationEntry = { id: '2', kind: 'helmx.input', data: { id: 'i', text: 'hi' } }
  assert.deepEqual(projectDetailEntry(input), input)
})

test('signature stripping: deep-removes thinkingSignature/textSignature/thoughtSignature while keeping everything else', { timeout: 60_000 }, () => {
  const entry: ConversationEntry = {
    id: '3',
    kind: 'pi.assistant',
    model: [
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '...', thinkingSignature: 'sig-1' },
          { type: 'text', text: 'hi', textSignature: 'sig-2' },
          { type: 'toolCall', id: 't', name: 'bash', arguments: {}, thoughtSignature: 'sig-3' },
        ],
      },
    ],
    data: { nested: { deep: [{ textSignature: 'sig-4', keep: 1 }] } },
  }
  const frozen = JSON.parse(JSON.stringify(entry))
  const projected = projectDetailEntry(entry)
  assert.equal(projected!.kind, 'pi.assistant')
  const content = (projected!.model![0] as { content: Array<Record<string, unknown>> }).content
  assert.equal('thinkingSignature' in content[0]!, false)
  assert.equal('textSignature' in content[1]!, false)
  assert.equal('thoughtSignature' in content[2]!, false)
  // entry.data carries plugin/helmx business JSON that may legitimately reuse those field names: strip only targets model payload.
  assert.deepEqual((projected!.data as any).nested.deep[0], { textSignature: 'sig-4', keep: 1 })
  // Input object must remain unmutated (shared across SSE/DB).
  assert.deepEqual(entry, frozen)
  // Other fields on original messages remain intact.
  assert.equal((content[2] as { name?: string }).name, 'bash')
})

test('stripEntrySignatures returns original object with zero copy when no signatures exist', { timeout: 60_000 }, () => {
  const entry: ConversationEntry = { id: '1', kind: 'pi.assistant', model: [{ role: 'assistant' }] }
  assert.equal(stripEntrySignatures(entry), entry)
})

test('truncates oversized plaintext: keeps head/tail, adds message-level markers, preserves trailing excerpt', { timeout: 60_000 }, () => {
  const head = 'H'.repeat(TOOL_RESULT_HEAD_CHARS)
  const mid = 'M'.repeat(3000)
  const tail = 'T'.repeat(200)
  const text = `${head}${mid}${tail}`
  const entry = toolResultEntry(text)
  const projected = projectDetailEntry(entry)!
  const msg = projected.model![0] as Record<string, unknown>
  assert.equal(msg['truncated'], true)
  assert.equal(msg['totalChars'], text.length)
  assert.equal(msg['totalLines'], text.split('\n').length)
  const out = ((msg['content'] as Array<{ type: string; text: string }>)[0]!.text)
  assert.ok(out.startsWith(head), 'preserves head')
  assert.ok(out.endsWith(tail), 'preserves tail')
  assert.ok(out.includes('helmx truncate'), 'omission marker describes itself')
  assert.ok(out.length < text.length, 'projected output is shorter than raw text')
  // Does not truncate at or below threshold.
  const small = projectDetailEntry(toolResultEntry('x'.repeat(TOOL_RESULT_TRUNCATE_THRESHOLD_CHARS)))
  assert.equal((small!.model![0] as Record<string, unknown>)['truncated'], undefined)
})

test('exempts short spill preview (<= 6 KiB) while truncating oversized bash 50 KiB spill tails and preserving [Artifact] marker', { timeout: 60_000 }, () => {
  const spillText =
    `${'S'.repeat(4200)}\n\n...[output truncated; full result of 50000 bytes written to artifact]...\n\n` +
    `--- trailing summary ---\n${'E'.repeat(200)}\n\n` +
    `[Artifact] id=0e4f0c8a-1111 name=tool-spill-x.txt size=50000 (read_artifact to inspect/search)`
  assert.ok(spillText.length <= ARTIFACT_SPILL_PREVIEW_EXEMPT_MAX_CHARS)
  const projected = projectDetailEntry(toolResultEntry(spillText))!
  const msg = projected.model![0] as Record<string, unknown>
  assert.equal(msg['truncated'], undefined, 'short spill preview stays exempt from double truncation')
  assert.equal(((msg['content'] as Array<{ text: string }>)[0]!.text), spillText, 'passes raw spill preview through untouched')

  const bashTail = 'B'.repeat(45 * 1024)
  const bashMarker = '[Artifact] id=99887766-abcd name=tool-spill-bash.txt size=90000 (read_artifact to inspect/search; bash: helmx artifacts get 99887766-abcd --output <path>)'
  const bashSpillText = `${bashTail}\n[Output truncated]\n${bashMarker}`
  const bashProjected = projectDetailEntry(toolResultEntry(bashSpillText))!
  const bashMsg = bashProjected.model![0] as Record<string, unknown>
  assert.equal(bashMsg['truncated'], true, 'oversized bash spill tail must be truncated at detail projection boundary')
  const bashOut = (bashMsg['content'] as Array<{ text: string }>)[0]!.text
  assert.ok(bashOut.length < 3_000, `truncated bash entry must stay compact (got ${bashOut.length})`)
  assert.ok(bashOut.includes(bashMarker), 'tail window must preserve trailing [Artifact] marker verbatim')
})

test('projectCompactDetailEntry: keeps timing/usage/tool names/[Artifact] markers while stripping thinking, details, and long bodies without mutating input', { timeout: 60_000 }, () => {
  assert.equal(projectCompactDetailEntry({ id: '1', kind: 'pi.system', data: {} }), undefined)

  const longInput: ConversationEntry = {
    id: '2',
    kind: 'helmx.input',
    data: { id: 'in-1', text: 'U'.repeat(900), origin: 'human' },
  }
  const inputSnap = JSON.parse(JSON.stringify(longInput))
  const compactInput = projectCompactDetailEntry(longInput)!
  assert.deepEqual(longInput, inputSnap)
  const inputData = compactInput.data as Record<string, unknown>
  assert.equal(inputData['truncated'], true)
  assert.equal(inputData['totalChars'], 900)
  assert.ok((inputData['text'] as string).length < 420)

  const assistant: ConversationEntry = {
    id: '3',
    kind: 'pi.assistant',
    model: [
      {
        role: 'assistant',
        provider: 'anthropic',
        model: 'claude-sonnet',
        timestamp: 1700000001000,
        durationMs: 2450,
        usage: { input: 100, output: 50, totalTokens: 150 },
        content: [
          { type: 'thinking', thinking: 'T'.repeat(5000), thinkingSignature: 'sig-t' },
          { type: 'text', text: 'A'.repeat(1000), textSignature: 'sig-a' },
          { type: 'toolCall', id: 'call-small', name: 'read', arguments: { path: 'a.ts' }, thoughtSignature: 'sig-c1' },
          { type: 'toolCall', id: 'call-big', name: 'write', arguments: { path: 'big.ts', content: 'C'.repeat(4000) } },
        ],
      },
    ],
  }
  const assistantSnap = JSON.parse(JSON.stringify(assistant))
  const compactAssistant = projectCompactDetailEntry(assistant)!
  assert.deepEqual(assistant, assistantSnap)
  const aMsg = compactAssistant.model![0] as Record<string, unknown>
  assert.equal(aMsg['durationMs'], 2450)
  assert.equal(aMsg['timestamp'], 1700000001000)
  assert.deepEqual(aMsg['usage'], { input: 100, output: 50, totalTokens: 150 })
  const blocks = aMsg['content'] as Array<Record<string, unknown>>
  assert.equal(blocks.some((b) => b['type'] === 'thinking'), false)
  assert.equal(blocks[0]!['type'], 'text')
  assert.equal(blocks[0]!['truncated'], true)
  assert.equal(blocks[0]!['totalChars'], 1000)
  assert.deepEqual(blocks[1]!['arguments'], { path: 'a.ts' })
  assert.equal((blocks[2]!['arguments'] as Record<string, unknown>)['_truncated'], true)
  assert.ok(((blocks[2]!['arguments'] as Record<string, unknown>)['_totalChars'] as number) > 4000)

  const toolArtMarker = '[Artifact] id=art-99 name=tool-spill.txt size=55000 (read_artifact to inspect/search)'
  const toolRes = toolResultEntry(`${'R'.repeat(3000)}\n${toolArtMarker}`, {
    timestamp: 1700000002000,
    durationMs: 812,
    isError: false,
    details: { huge: 'D'.repeat(20000) },
  })
  const toolSnap = JSON.parse(JSON.stringify(toolRes))
  const compactTool = projectCompactDetailEntry(toolRes)!
  assert.deepEqual(toolRes, toolSnap)
  const tMsg = compactTool.model![0] as Record<string, unknown>
  assert.equal('details' in tMsg, false)
  assert.equal(tMsg['durationMs'], 812)
  assert.equal(tMsg['timestamp'], 1700000002000)
  assert.equal(tMsg['toolName'], 'bash')
  assert.equal(tMsg['truncated'], true)
  const tOut = (tMsg['content'] as Array<{ text: string }>)[0]!.text
  assert.ok(tOut.includes(toolArtMarker))
  assert.ok(tOut.length < 500)
})

test('still truncates plaintext content even when details exist (passes details through intact)', { timeout: 60_000 }, () => {
  const text = `${'H'.repeat(TOOL_RESULT_HEAD_CHARS)}${'M'.repeat(2000)}${'T'.repeat(TOOL_RESULT_TAIL_CHARS)}`
  const entry = toolResultEntry(text, { details: { ui: 'meta', thinkingSignature: 'business-value' }, durationMs: 12 })
  const projected = projectDetailEntry(entry)!
  const msg = projected.model![0] as Record<string, unknown>
  assert.equal(msg['truncated'], true)
  // details is structured plugin JSON: matching signature key names are kept intact (stripping applies only to assistant content blocks).
  assert.deepEqual(msg['details'], { ui: 'meta', thinkingSignature: 'business-value' })
  assert.equal(msg['durationMs'], 12)
})

test('exempts parseable JSON envelopes (subagent/SubagentWorkflow structured results)', { timeout: 60_000 }, () => {
  const json = JSON.stringify({ ok: true, runId: 'r1', result: 'x'.repeat(4000) })
  const projected = projectDetailEntry(toolResultEntry(json))!
  const msg = projected.model![0] as Record<string, unknown>
  assert.equal(msg['truncated'], undefined)
  assert.equal(((msg['content'] as Array<{ text: string }>)[0]!.text), json)
  // JSON + trailing [subagent ...] footer line: also exempt (body parses after stripping footer).
  const withFooter = `${json}\n[subagent complete: background runId=r1 registered]`
  const footerProjected = projectDetailEntry(toolResultEntry(withFooter))!
  assert.equal((footerProjected.model![0] as Record<string, unknown>)['truncated'], undefined)
  // Large non-JSON plaintext is still truncated.
  const plain = `${json}\nfollowed by regular text output ${'z'.repeat(4000)}`
  const truncated = projectDetailEntry(toolResultEntry(plain))!
  assert.equal((truncated.model![0] as Record<string, unknown>)['truncated'], true)
})

test('string content vs non-plaintext content: truncates strings, leaves non-plaintext untouched', { timeout: 60_000 }, () => {
  const entry: ConversationEntry = {
    id: '6',
    kind: 'pi.tool-result',
    model: [{ role: 'toolResult', toolCallId: 'c', toolName: 'bash', content: 'z'.repeat(4000) }],
  }
  const projected = projectDetailEntry(entry)!
  const msg = projected.model![0] as Record<string, unknown>
  assert.equal(msg['truncated'], true)
  assert.equal(typeof msg['content'], 'string')
  assert.ok((msg['content'] as string).length < 4000)

  const binary: ConversationEntry = {
    id: '7',
    kind: 'pi.tool-result',
    model: [
      {
        role: 'toolResult',
        toolCallId: 'c',
        toolName: 'read',
        content: [{ type: 'image', data: 'a'.repeat(4000), mimeType: 'image/png' }],
      },
    ],
  }
  const binarySnapshot = JSON.parse(JSON.stringify(binary))
  const binaryProjected = projectDetailEntry(binary)!
  assert.notEqual(binaryProjected, binary)
  assert.deepEqual(binary, binarySnapshot, 'must not mutate input entry with image block')
  const binMsg = binaryProjected.model![0] as Record<string, unknown>
  assert.equal(binMsg['truncated'], true)
  assert.deepEqual(binMsg['content'], [{ type: 'text', text: '[image: image/png]' }])
})

test('pageVisibleEntries: hides pi.system inside paging loop so limit counts visible entries', { timeout: 60_000 }, async () => {
  // Descending source entries: 9=pi.system, 8=visible, 7=pi.system, 6=visible, 5=visible, 4=pi.system, 3=visible.
  const items = [
    { id: 9, kind: 'pi.system' },
    { id: 8, kind: 'pi.assistant' },
    { id: 7, kind: 'pi.system' },
    { id: 6, kind: 'pi.tool-result' },
    { id: 5, kind: 'helmx.input' },
    { id: 4, kind: 'pi.system' },
    { id: 3, kind: 'pi.assistant' },
  ]
  const pages: Array<{ items: Array<{ id: number; kind: string }>; next?: unknown }> = [
    { items: items.slice(0, 3), next: { after: 7 } },
    { items: items.slice(3, 6), next: { after: 4 } },
    { items: items.slice(6), next: undefined },
  ]
  let call = 0
  const fauxConversation = {
    entries: async (_opts: unknown, limit: number, _cursor: unknown) => {
      const page = pages[Math.min(call, pages.length - 1)]!
      call += 1
      return { items: page.items.slice(0, limit) as never, ...(page.next !== undefined ? { next: page.next } : {}) }
    },
  }
  const { collected, nextCursor } = await pageVisibleEntries(
    fauxConversation as never,
    3,
    undefined,
    [],
  )
  assert.deepEqual(
    collected.map((e) => e.id),
    [8, 6, 5],
    'collects 3 visible items (skips pi.system and pulls older pages as needed)',
  )
  assert.notEqual(nextCursor, undefined, 'returns cursor when older entries remain')
})
