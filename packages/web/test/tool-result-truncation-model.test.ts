import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ConversationEntry } from '@helmx/protocol'
import { withFetchJson } from './helpers/fetch-stub.js'
import { ApiClientError, conversationsApi } from '../src/lib/api.js'
import { buildTimelineItems, readResultTruncation, type ToolTrace } from '../src/conversation/timeline-model.js'
import { readBodyData, truncationPreviewNote } from '../src/conversation/tool-body-model.js'
import { createWebTranslator } from '../src/i18n/catalog.js'

const enT = createWebTranslator('en')
const entry = (id: string, kind: string, extra: { data?: unknown; model?: unknown[] } = {}): ConversationEntry =>
  ({ id, kind, ...(extra.data !== undefined ? { data: extra.data } : {}), ...(extra.model !== undefined ? { model: extra.model } : {}) })
const truncResult = (id: string, callId: string, preview: string, totals: { totalChars?: number; totalLines?: number } = {}) =>
  entry(id, 'pi.tool-result', { model: [{ role: 'toolResult', toolCallId: callId, toolName: 'bash', content: [{ type: 'text', text: preview }], truncated: true, ...totals }] })
function collectToolTraces(items: ReturnType<typeof buildTimelineItems>): ToolTrace[] {
  const traces: ToolTrace[] = []
  for (const item of items) {
    if (item.kind !== 'assistant') continue
    for (const seg of item.segments) {
      if (seg.kind === 'tool') traces.push(seg.tool)
      else if (seg.kind === 'step-group') for (const s of seg.steps) if (s.kind === 'tool') traces.push(s.tool)
    }
  }
  return traces
}

test('readResultTruncation, buildTimelineItems 归一/独立行/回填, readBodyData, truncationPreviewNote, getEntry', async () => {
  for (const bad of [null, 'x', {}, { truncated: false }]) assert.equal(readResultTruncation(bad), undefined)
  assert.deepEqual(readResultTruncation({ truncated: true }), { truncated: true })
  assert.deepEqual(readResultTruncation({ truncated: true, totalChars: 2048, totalLines: 64 }), { truncated: true, totalChars: 2048, totalLines: 64 })
  assert.deepEqual(readResultTruncation({ truncated: true, totalChars: -1, totalLines: Number.POSITIVE_INFINITY }), { truncated: true })

  // Paired toolResult + orphan toolResult + full backfill
  const paired = collectToolTraces(buildTimelineItems([
    entry('1', 'helmx.input', { data: { text: 'run', origin: 'human' } }),
    entry('2', 'pi.assistant', { model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'pnpm test' } }] }] }),
    truncResult('3', 'call-1', '预览输出', { totalChars: 9000, totalLines: 300 }),
  ]))
  assert.ok(paired.length === 1 && paired[0]!.resultText === '预览输出' && paired[0]!.resultEntryId === '3')
  assert.deepEqual(paired[0]!.resultTruncation, { truncated: true, totalChars: 9000, totalLines: 300 })

  const orphan = collectToolTraces(buildTimelineItems([truncResult('9', 'call-x', '独立结果预览')]))
  assert.ok(orphan.length === 1 && orphan[0]!.resultTruncation?.truncated && orphan[0]!.resultEntryId === '9')

  const fullText = Array.from({ length: 40 }, (_, i) => `line-${i}`).join('\n')
  const full = collectToolTraces(buildTimelineItems([
    entry('2', 'pi.assistant', { model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'ls' } }] }] }),
    entry('3', 'pi.tool-result', { model: [{ role: 'toolResult', toolCallId: 'call-1', toolName: 'bash', content: [{ type: 'text', text: fullText }] }] }),
  ]))[0]!
  assert.ok(full.resultTruncation === undefined && full.resultText === fullText)

  // readBodyData & truncationPreviewNote
  const withMeta = readBodyData({ key: 't', toolName: 'read', status: 'done', isError: false, resultText: '预览', resultTruncation: { truncated: true, totalLines: 99 }, presentationMeta: { path: '/a.ts', nodeId: 'local', content: 'ignored' } })
  assert.ok(withMeta.content === '预览' && withMeta.language === 'typescript')
  assert.equal(readBodyData({ key: 't', toolName: 'read', status: 'done', isError: false, resultText: '预览', resultTruncation: { truncated: true, totalLines: 99 } }).content, '预览')

  assert.equal(truncationPreviewNote({ truncated: true }, enT), 'Output too long; showing a preview only')
  assert.equal(truncationPreviewNote({ truncated: true, totalLines: 300 }, enT), 'Output too long; showing a preview only (300 lines in total)')
  assert.equal(truncationPreviewNote({ truncated: true, totalChars: 9000 }, enT), 'Output too long; showing a preview only (9000 chars in total)')

  // conversationsApi.getEntry valid & invalid entryId
  const fullEntry = { id: '42', kind: 'pi.tool-result', model: [] }
  await withFetchJson({ '/api/conversations/7/entries/42': fullEntry }, async ({ calls }) => {
    const got = await conversationsApi.getEntry(7, '42')
    assert.equal(calls[0]!.url, '/api/conversations/7/entries/42')
    assert.deepEqual(got, fullEntry)
  })
  await withFetchJson({}, async ({ calls }) => {
    for (const bad of ['3oops', ' 3', '-1', '1e2', 3.5, 0, '', String(Number.MAX_SAFE_INTEGER + 1)]) {
      await assert.rejects(async () => conversationsApi.getEntry(7, bad as string), (err: unknown) => err instanceof ApiClientError && err.code === 'validation_error' && err.status === 400)
    }
    assert.equal(calls.length, 0)
  })
})
