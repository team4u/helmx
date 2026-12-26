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
      else if (seg.kind === 'step-group') for (const s of seg.steps) if (s.kind === 'tool') traces.push(s.tool)
    }
  }
  return traces
}
