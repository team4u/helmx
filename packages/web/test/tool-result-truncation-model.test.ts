/**
 * 服务端截断预览纯函数单测（零 DOM）：
 * - readResultTruncation 边界收窄；buildTimelineItems 归一与回填闭环；
 * - readBodyData 始终读取原始 resultText 通道；truncationPreviewNote 绝不把预览行数冒充全文总量；
 * - conversationsApi.getEntry：数字字符串转正整数入 URL；非法 entryId 显式抛错不发请求。
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ConversationEntry } from '@helmx/protocol'
import { withFetchJson } from './helpers/fetch-stub.js'
import { ApiClientError, conversationsApi } from '../src/lib/api.js'
import {
  buildTimelineItems,
  readResultTruncation,
  type ToolTrace,
} from '../src/conversation/timeline-model.js'
import { readBodyData, truncationPreviewNote } from '../src/conversation/tool-body-model.js'
import { createWebTranslator } from '../src/i18n/catalog.js'

const enT = createWebTranslator('en')

const entry = (id: string, kind: string, extra: { data?: unknown; model?: unknown[] } = {}): ConversationEntry => ({
  id,
  kind,
  ...(extra.data !== undefined ? { data: extra.data } : {}),
  ...(extra.model !== undefined ? { model: extra.model } : {}),
})

const truncatedResultEntry = (
  id: string,
  callId: string,
  preview: string,
  totals: { totalChars?: number; totalLines?: number } = {},
): ConversationEntry =>
  entry(id, 'pi.tool-result', {
    model: [{
      role: 'toolResult',
      toolCallId: callId,
      toolName: 'bash',
      content: [{ type: 'text', text: preview }],
      truncated: true,
      ...(totals.totalChars !== undefined ? { totalChars: totals.totalChars } : {}),
      ...(totals.totalLines !== undefined ? { totalLines: totals.totalLines } : {}),
    }],
  })

function collectToolTraces(items: ReturnType<typeof buildTimelineItems>): ToolTrace[] {
  const traces: ToolTrace[] = []
  for (const item of items) {
    if (item.kind !== 'assistant') continue
    for (const seg of item.segments) {
      if (seg.kind === 'tool') traces.push(seg.tool)
      else if (seg.kind === 'step-group') {
        for (const step of seg.steps) if (step.kind === 'tool') traces.push(step.tool)
      }
    }
  }
  return traces
}

test('readResultTruncation：truncated 必须 true，totals 仅收窄有限非负数', () => {
  assert.equal(readResultTruncation(null), undefined)
  assert.equal(readResultTruncation('x'), undefined)
  assert.equal(readResultTruncation({}), undefined)
  assert.equal(readResultTruncation({ truncated: false }), undefined)
  assert.deepEqual(readResultTruncation({ truncated: true }), { truncated: true })
  assert.deepEqual(
    readResultTruncation({ truncated: true, totalChars: 2048, totalLines: 64 }),
    { truncated: true, totalChars: 2048, totalLines: 64 },
  )
  assert.deepEqual(
    readResultTruncation({ truncated: true, totalChars: -1, totalLines: Number.POSITIVE_INFINITY }),
    { truncated: true },
  )
})

test('buildTimelineItems：marker 随 toolResult 消息归一到配对 ToolTrace，携带 entry id', () => {
  const items = buildTimelineItems([
    entry('1', 'helmx.input', { data: { text: 'run', origin: 'human' } }),
    entry('2', 'pi.assistant', {
      model: [{
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'pnpm test' } }],
      }],
    }),
    truncatedResultEntry('3', 'call-1', '预览输出', { totalChars: 9000, totalLines: 300 }),
  ])
  const traces = collectToolTraces(items)
  assert.equal(traces.length, 1)
  assert.equal(traces[0]!.resultText, '预览输出')
  assert.deepEqual(traces[0]!.resultTruncation, { truncated: true, totalChars: 9000, totalLines: 300 })
  assert.equal(traces[0]!.resultEntryId, '3')
})

test('buildTimelineItems：无配对 toolCall 的独立工具行同样携带 marker 与 entry id', () => {
  const traces = collectToolTraces(buildTimelineItems([truncatedResultEntry('9', 'call-x', '独立结果预览')]))
  assert.equal(traces.length, 1)
  assert.equal(traces[0]!.resultTruncation?.truncated, true)
  assert.equal(traces[0]!.resultEntryId, '9')
})

test('回填闭环：全文条目（无 marker）重建后截断标记消失、resultText 为全文', () => {
  const fullText = Array.from({ length: 40 }, (_, i) => `line-${i}`).join('\n')
  const items = buildTimelineItems([
    entry('2', 'pi.assistant', {
      model: [{
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'ls' } }],
      }],
    }),
    entry('3', 'pi.tool-result', {
      model: [{
        role: 'toolResult',
        toolCallId: 'call-1',
        toolName: 'bash',
        content: [{ type: 'text', text: fullText }],
      }],
    }),
  ])
  const tool = collectToolTraces(items)[0]!
  assert.equal(tool.resultTruncation, undefined)
  assert.equal(tool.resultText, fullText)
})

test('readBodyData：始终读取 resultText（不消费 presentationMeta.content），path 优先来自 presentationMeta', () => {
  const withMeta = readBodyData({
    key: 't',
    toolName: 'read',
    status: 'done',
    isError: false,
    resultText: '预览',
    resultTruncation: { truncated: true, totalLines: 99 },
    presentationMeta: { path: '/a.ts', nodeId: 'local', content: '不应被读取的 details.content' },
  })
  assert.equal(withMeta.content, '预览')
  assert.equal(withMeta.language, 'typescript')

  const raw = readBodyData({
    key: 't',
    toolName: 'read',
    status: 'done',
    isError: false,
    resultText: '预览',
    resultTruncation: { truncated: true, totalLines: 99 },
  })
  assert.equal(raw.content, '预览')
})

test('truncationPreviewNote：总量未知不伪造，绝不把预览行数当全文', () => {
  assert.equal(truncationPreviewNote({ truncated: true }, enT), 'Output too long; showing a preview only')
  assert.equal(
    truncationPreviewNote({ truncated: true, totalLines: 300 }, enT),
    'Output too long; showing a preview only (300 lines in total)',
  )
  assert.equal(
    truncationPreviewNote({ truncated: true, totalChars: 9000 }, enT),
    'Output too long; showing a preview only (9000 chars in total)',
  )
})

test('getEntry 请求 /api/conversations/:id/entries/:entryId，数字字符串转正整数', async () => {
  const full = { id: '42', kind: 'pi.tool-result', model: [] }
  await withFetchJson({ '/api/conversations/7/entries/42': full }, async ({ calls }) => {
    const got = await conversationsApi.getEntry(7, '42')
    assert.equal(calls[0]!.url, '/api/conversations/7/entries/42')
    assert.deepEqual(got, full)
  })
})

test('getEntry 对非法 entryId 显式抛错，不发出请求', async () => {
  await withFetchJson({}, async ({ calls }) => {
    for (const bad of ['3oops', ' 3', '-1', '1e2', 3.5, 0, '', String(Number.MAX_SAFE_INTEGER + 1)]) {
      await assert.rejects(
        async () => conversationsApi.getEntry(7, bad as string),
        (err: unknown) => {
          assert.ok(err instanceof ApiClientError)
          assert.equal(err.code, 'validation_error')
          assert.equal(err.status, 400)
          return true
        },
      )
    }
    assert.equal(calls.length, 0, '校验失败绝不发请求')
  })
})
