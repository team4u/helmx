import type { AssistantSegment, AssistantTurn, ToolTrace } from './timeline-model.js'

export interface AssistantTurnBusyOptions { isLatestTurn?: boolean }

export function* turnTools(segments: readonly AssistantSegment[]) {
  for (const segment of segments) {
    if (segment.kind === 'tool') yield segment.tool
  }
}

export function isAssistantTurnBusy(turn: AssistantTurn, conversation: { id: number; status?: string }, options?: AssistantTurnBusyOptions): boolean {
  if (turn.live || (options?.isLatestTurn && (conversation.status === 'working' || conversation.status === 'blocked'))) return true
  return hasPendingTool(turn) || turn.segments.some(segment => segment.kind === 'thinking' && segment.thinking.active)
}

// Missing receipts describe incomplete history. A later settled reply proves those calls no longer block it.
export function hasPendingTool(turn: AssistantTurn): boolean {
  let answered = false
  for (let i = turn.segments.length - 1; i >= 0; i--) {
    const segment = turn.segments[i]!
    if (segment.kind === 'text' && segment.response.state === 'settled' && segment.text.trim()) answered = true
    if (segment.kind === 'tool' && (segment.tool.status === 'running' || (!answered && segment.tool.status === 'unknown'))) return true
  }
  return false
}

export const toolStatusIcon = (tool: ToolTrace): string =>
  tool.status === 'running' ? 'loader' : tool.isError ? 'x' : tool.status === 'done' ? 'check' : 'circle'
