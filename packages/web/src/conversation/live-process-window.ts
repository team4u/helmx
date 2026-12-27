import { isJsonObject, omitUndefined, type ConversationEntry, type PluginUiContribution } from '@helmx/protocol/browser'
import { groupUiContributions } from '../lib/types.js'
import { estimateEntryBytes } from './entry-window-model.js'
import { isAssistantMessage, isFailedMsg, readPositiveTs } from './timeline-entries.js'
import { buildToolViewIndex, matchTimelineRenderer, type ToolViewLookup } from './timeline-plugins.js'

// Keep enough completed calls to fill the activity preview even while the next round is streaming.
const RECENT_ENTRIES = 12
const MAX_BUFFERED = 64
const MAX_BYTES = 1024 * 1024

interface Range {
  throughEntryId: number
  toolCount: number
  thinkingCount: number
  startedAt?: number
  endedAt?: number
}

/** Only sealed native tool rounds can leave the live window. Keep partially settled parallel calls together. */
function sealedRound(entries: readonly ConversationEntry[], start: number, end: number, lookup?: ToolViewLookup): Range | undefined {
  const first = entries[start]!
  if (first.kind !== 'pi.assistant' || first.quiet || first.model?.length !== 1) return
  const msg = first.model[0]
  if (!isAssistantMessage(msg) || isFailedMsg(msg) || !Array.isArray(msg.content)) return
  const calls = new Set<string>()
  let thinkingCount = 0
  for (const block of msg.content) {
    if (!isJsonObject(block)) return
    if (block.type === 'thinking') { thinkingCount++; continue }
    if (block.type === 'text') continue
    if (block.type !== 'toolCall' && block.type !== 'tool_use') return
    const id = block.id ?? block.callId, name = block.name
    if (typeof id !== 'string' || !id || calls.has(id) || typeof name !== 'string') return
    // A receipt can promote a step to a decision or a card. Retain the whole round in that case.
    const spec = lookup?.(name, block.arguments ?? block.input)?.spec
    if (name === 'ask_user' || name === 'write' || name === 'edit' || spec?.line?.some(line => line.outcome) ||
        (spec?.placement && spec.placement !== 'step' && spec.placement !== 'log')) return
    calls.add(id)
  }
  const toolCount = calls.size
  if (!toolCount) return
  let endedAt: number | undefined
  for (let i = start + 1; i < end; i++) {
    const receipt = entries[i]!
    if (!receipt.model?.length || receipt.quiet) return
    for (const result of receipt.model) {
      if (!isJsonObject(result) || typeof result.toolCallId !== 'string' || !calls.delete(result.toolCallId)) return
      const time = readPositiveTs(result.timestamp) ?? receipt.createdAt
      if (time !== undefined) endedAt = Math.max(time, endedAt ?? 0)
    }
  }
  if (calls.size) return
  return omitUndefined({ throughEntryId: entries[end - 1]!.id, toolCount, thinkingCount, startedAt: readPositiveTs(msg.timestamp) ?? first.createdAt, endedAt })
}

function isLiveStep(entry: ConversationEntry) {
  return !entry.replySource && (entry.kind === 'pi.assistant' || entry.kind === 'pi.tool-result')
}

/** Past process pages are recoverable by range. Never retain a second copy of their data in the store. */
export function compactLiveProcess(entries: ConversationEntry[], contributions: PluginUiContribution[]) {
  const tail = entries.length - RECENT_ENTRIES
  if (tail < 2) return entries
  let bytes = 0, count = 0, start = tail
  for (; start > 0; start--) {
    const entry = entries[start - 1]!
    if (!isLiveStep(entry)) break
    bytes += estimateEntryBytes(entry)
    count++
    if (count >= MAX_BUFFERED || bytes >= MAX_BYTES) break
  }
  if (count < MAX_BUFFERED && bytes < MAX_BYTES) return entries
  const { toolViews, timelineRenderers } = groupUiContributions(contributions)
  const lookup = buildToolViewIndex(toolViews)
  const kept: ConversationEntry[] = []
  // Only inspect the active suffix. Earlier history was projected by the server.
  while (start > 0 && isLiveStep(entries[start - 1]!)) start--
  const prior = entries[start - 1]
  if (prior?.kind === 'helmx.process') start--
  let changed = false
  for (let i = start; i < tail;) {
    const first = entries[i]!
    let end = i + 1
    while (end < entries.length && entries[end]!.kind === 'pi.tool-result') end++
    const range = end <= tail ? sealedRound(entries, i, end, lookup) : undefined
    if (!range || (timelineRenderers.length && entries.slice(i, end).some(entry => matchTimelineRenderer(entry, timelineRenderers)))) {
      kept.push(...entries.slice(i, end))
    } else {
      const previous = kept.at(-1)
      const merge = previous?.kind === 'helmx.process' && previous.readingTurnId === first.readingTurnId
      if (merge) {
        kept.pop()
        const before = previous.data as Range
        range.toolCount += before.toolCount
        range.thinkingCount += before.thinkingCount
        if (before.startedAt !== undefined) range.startedAt = before.startedAt
      }
      kept.push({ id: merge ? previous.id : first.id, kind: 'helmx.process', data: range, ...omitUndefined({ readingTurnId: first.readingTurnId }) })
      changed = true
    }
    i = end
    if (i >= tail) return changed ? [...entries.slice(0, start), ...kept, ...entries.slice(i)] : entries
  }
  return entries
}
