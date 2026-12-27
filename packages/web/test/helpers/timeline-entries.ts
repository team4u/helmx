import type { ConversationEntry } from '@helmx/protocol'
import type { TimelineItem, ToolTrace } from '../../src/conversation/timeline-model.js'

export const entry = (id: number, kind: string, extra: { data?: unknown; model?: unknown[]; createdAt?: number } = {}): ConversationEntry => ({
  id, kind,
  ...(extra.createdAt !== undefined ? { createdAt: extra.createdAt } : {}),
  ...(extra.data !== undefined ? { data: extra.data } : {}),
  ...(extra.model !== undefined ? { model: extra.model } : {}),
})

export const humanEntry = (id: number, text: string, extra: Record<string, unknown> = {}) =>
  entry(id, 'helmx.input', { data: { text, origin: 'human', ...extra } })
export const assistantEntry = (id: number, blocks: unknown[], createdAt?: number): ConversationEntry =>
  entry(id, 'pi.assistant', { model: [{ role: 'assistant', content: blocks }], createdAt })
export const toolCall = (callId: string, name: string, input: Record<string, unknown>) => ({ type: 'toolCall', id: callId, name, arguments: input })
export const toolRes = (id: number, callId: string, toolName: string, opts: { isError?: boolean; text?: string; durationMs?: number; details?: unknown } = {}): ConversationEntry =>
  entry(id, 'pi.tool-result', {
    model: [{
      role: 'toolResult', toolCallId: callId, toolName,
      content: opts.text !== undefined ? [{ type: 'text', text: opts.text }] : [],
      isError: opts.isError === true,
      ...(opts.durationMs !== undefined ? { durationMs: opts.durationMs } : {}),
      ...(opts.details !== undefined ? { details: opts.details } : {}),
    }],
  })

export function collectToolTraces(items: readonly TimelineItem[]): ToolTrace[] {
  const traces: ToolTrace[] = []
  for (const item of items) {
    if (item.kind !== 'assistant') continue
    for (const seg of item.segments) {
      if (seg.kind === 'tool') traces.push(seg.tool)
    }
  }
  return traces
}

/** A compacted dialogue followed much later by a published result from a quiet turn. */
export function publishedReplyEntries(): ConversationEntry[] {
  const reply = (id: number, timestamp: number, durationMs: number, text: string): ConversationEntry => ({
    id, kind: 'pi.assistant', model: [{ role: 'assistant', provider: 'test', model: 'same', timestamp, durationMs, stopReason: 'stop', content: [{ type: 'text', text }] }],
  })
  return [
    { ...humanEntry(305706, '检查变更'), readingTurnId: 305706 },
    { id: 305711, kind: 'helmx.process', readingTurnId: 305706, data: { throughEntryId: 305740, toolCount: 1, thinkingCount: 0, startedAt: 1798389904639 } },
    { ...reply(305741, 1798389933565, 10948, '已检查。'), readingTurnId: 305706, taskId: 7 },
    { ...reply(306023, 1798390117176, 13631, '验收通过。\n## 验收记录\n构建成功。'), readingTurnId: 306023, taskId: 8, replySource: { label: '工作完成 · #297141' } },
  ]
}
