import {
  isJsonObject, isPlainObject, MCP_META_TOOL_NAME, pickDefinedFields, type ConversationEntry, type TimelineRendererProps,
  type TimelineRendererSpec, type TimelineToolCallSummary, type ToolViewProps, type ToolViewSpec,
} from '@helmx/protocol/browser'
import type { TimelineItem, ToolTrace } from './timeline-model.js'
import { turnTools } from './timeline-assistant.js'

export interface QualifiedRenderer { pluginId: string; spec: TimelineRendererSpec }
export interface QualifiedToolView { pluginId: string; spec: ToolViewSpec }

export function sortByPriorityDescStable<T extends { spec: { priority?: number } }>(items: ReadonlyArray<T>): T[] {
  return [...items].sort((a, b) => (b.spec.priority ?? 0) - (a.spec.priority ?? 0))
}

export function matchSortedTimelineRenderer(entry: TimelineRendererProps['entry'], sorted: ReadonlyArray<QualifiedRenderer> | undefined): QualifiedRenderer | undefined {
  if (!sorted?.length) return undefined
  const data = isJsonObject(entry.data) ? entry.data : undefined
  const meta = data && isJsonObject(data.meta) ? data.meta : undefined
  const metaR = typeof meta?.renderer === 'string' ? meta.renderer : undefined
  const ownR = typeof data?.renderer === 'string' ? data.renderer : undefined
  return sorted.find((r) => {
    const kinds = r.spec.kinds
    if (kinds !== undefined && (!Array.isArray(kinds) || !kinds.includes(entry.kind))) return false
    const want = r.spec.matchMeta?.renderer
    return want === undefined || metaR === want || ownR === want
  })
}

export const matchTimelineRenderer = (entry: ConversationEntry, renderers: ReadonlyArray<QualifiedRenderer> | undefined): QualifiedRenderer | undefined =>
  renderers?.length ? matchSortedTimelineRenderer(entry, sortByPriorityDescStable(renderers)) : undefined

const MCP_TOOL_PREFIX = 'mcp__helmx__'
const ACTION_TOOLS = new Set(['run_action', MCP_META_TOOL_NAME, MCP_TOOL_PREFIX + MCP_META_TOOL_NAME])
export const isActionTool = (name: string) => ACTION_TOOLS.has(name)
export type ToolViewLookup = (toolName: string, input: unknown) => QualifiedToolView | undefined

function actionEnvelope(toolName: string, input: unknown) {
  if (isActionTool(toolName) && isPlainObject(input) && input.describe !== true && input.discover !== true && typeof input.actionId === 'string') {
    return { actionId: input.actionId, input: input.input }
  }
}

export function buildToolViewIndex(toolViews: ReadonlyArray<QualifiedToolView> | undefined): ToolViewLookup | undefined {
  if (!toolViews?.length) return undefined
  // Both indexes use the same rank so ties across name and action matches respect declaration order.
  const sorted = sortByPriorityDescStable(toolViews)
  const byName = new Map<string, number>()
  const byAction = new Map<string, number>()
  for (const [rank, { pluginId, spec }] of sorted.entries()) {
    if (!Array.isArray(spec.toolNames)) continue
    for (const name of spec.toolNames) {
      if (!byName.has(name)) byName.set(name, rank)
      if (spec.actionId && !byName.has(MCP_TOOL_PREFIX + name)) byName.set(MCP_TOOL_PREFIX + name, rank)
    }
    if (spec.actionId) {
      const qualified = `${pluginId}.${spec.actionId}`
      if (!byAction.has(qualified)) byAction.set(qualified, rank)
    }
  }
  return (toolName, input) => {
    let rank = byName.get(toolName)
    const envelope = actionEnvelope(toolName, input)
    if (envelope) {
      const actionRank = byAction.get(envelope.actionId)
      if (actionRank !== undefined && (rank === undefined || actionRank < rank)) rank = actionRank
    }
    return rank === undefined ? undefined : sorted[rank]
  }
}

export const findToolView = (toolName: string, toolViews: ReadonlyArray<QualifiedToolView> | undefined, input?: unknown): QualifiedToolView | undefined =>
  buildToolViewIndex(toolViews)?.(toolName, input)

/** Direct tools may have an ordinary argument named input. Only unwrap a matched action envelope. */
export function actionToolInput(tool: ToolTrace): unknown {
  const actionId = tool.toolView?.spec.actionId
  if (!actionId || !isActionTool(tool.toolName)) return tool.input
  const envelope = actionEnvelope(tool.toolName, tool.input)
  return envelope?.actionId === `${tool.toolView?.pluginId}.${actionId}` ? envelope.input : undefined
}

const mapToolViewStatus = (s: ToolTrace['status']): 'running' | 'error' | 'done' => (s === 'running' ? 'running' : s === 'error' ? 'error' : 'done')

export function collectToolCallsByName(items: ReadonlyArray<TimelineItem>): Map<string, TimelineToolCallSummary[]> {
  const byName = new Map<string, TimelineToolCallSummary[]>()
  let index = 0
  const push = (tool: ToolTrace) => {
    if (!tool.callId || !tool.toolName) return
    const summary: TimelineToolCallSummary = {
      callId: tool.callId,
      toolName: tool.toolName,
      index: index++,
      status: mapToolViewStatus(tool.status),
      ...(tool.input !== undefined ? { input: tool.input } : {}),
      ...(tool.presentationMeta !== undefined ? { presentationMeta: tool.presentationMeta } : {}),
    }
    const list = byName.get(tool.toolName)
    if (list) list.push(summary)
    else byName.set(tool.toolName, [summary])
  }
  for (const item of items) {
    if (item.kind !== 'assistant') continue
    for (const tool of turnTools(item.segments)) push(tool)
  }
  return byName
}

export function buildToolViewProps(tool: ToolTrace, conversationId: number): ToolViewProps {
  return {
    callId: tool.callId ?? '',
    toolName: tool.toolName,
    status: mapToolViewStatus(tool.status),
    ...(tool.resultText !== undefined ? { result: tool.resultText } : {}),
    isError: tool.isError,
    ...pickDefinedFields(tool, 'input', 'resultTruncation', 'presentationMeta', 'startedAt', 'durationMs', 'artifactRef', 'inputEntryId'),
    conversationId,
  }
}
