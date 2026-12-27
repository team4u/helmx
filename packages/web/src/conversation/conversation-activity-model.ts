import type { ConversationLive } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { formatDurationMs } from '../lib/format.js'
import type { AssistantTurn, ToolTrace } from './timeline-model.js'
import { redactDisplayText } from './credential-patterns.js'
import { clipLine, isCommand, publicLine } from './tool-line.js'
import { isAnswerPlacement, isToolFailed } from './tool-placement.js'
import { turnRecords, type ProcessRecord, type ToolRecord } from './turn-presentation.js'

export type ConversationActivity =
  | ToolRecord
  | { kind: 'thinking'; text: string; active?: boolean; durationMs?: number }
  | { kind: 'generating'; text?: string }
  | { kind: 'blocked'; text?: string }
  | { kind: 'note'; text: string }
  | { kind: 'output'; toolKey: string; text: string }

export type ActivityRow = { key: string } & ConversationActivity
export type ActivityOutput = Extract<ActivityRow, { kind: 'output' }>

export function activityExcerpt(text: string | undefined): string {
  if (!text) return ''
  const last = redactDisplayText(text).text.trimEnd().split(/[\r\n]/).at(-1)!
  return clipLine(last.trimStart()).replace(/^(?:#{1,6}|[-*])\s+/, '').replace(/\s+/g, ' ')
}

// A command may also print a file, a diff or an environment dump. Only preview short progress lines.
const PROGRESS_LINE = /\d\s*(?:%|\/\s*\d|of\s+\d)|(?:^|[\s_-])\d+$|\b(?:pass(?:ed)?|fail(?:ed)?|skipped|running|checking|loading|building|completed|done|progress|success|error|warning)\b|进度|完成|通过|失败|正在|检查中/i

export function commandProgress(tool: ToolTrace, limit: number): ActivityOutput[] {
  if (limit < 1 || tool.status !== 'running' || !isCommand(tool)) return []
  const output: ActivityOutput[] = []
  if (!tool.resultText) return output
  const command = redactDisplayText(tool.input.command)
  if (command.mentionsCredential) return output
  const lines = tool.resultText.slice(-4096).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').split(/[\r\n]/)
  // An external trace can start with the clipped suffix of a sensitive value.
  if (tool.resultText.length > 4096) lines.shift()
  for (let i = lines.length - 1; i >= 0 && output.length < limit; i--) {
    const line = lines[i]!.trim()
    if (!line || line.length > 200 || /[{};=`"'<>]|\w\(|\w{32}/.test(line) || !PROGRESS_LINE.test(line)) continue
    const { text, mentionsCredential } = redactDisplayText(line)
    if (mentionsCredential || text === output[0]?.text) continue
    // Line numbers reset as the server trims the rolling tail. Surviving rows keep their identity.
    output.unshift({ kind: 'output', key: `${tool.key}:output:${text}`, toolKey: tool.key, text })
  }
  return output
}

export function stepActivity(step: ToolRecord | Extract<ProcessRecord, { kind: 'thinking' }>): ActivityRow {
  if (step.kind === 'tool') return step
  const { key, active, responseDurationMs } = step.thinking
  return { kind: 'thinking', key, text: '', active, durationMs: responseDurationMs }
}

export function thinkingLinePresentation(row: Extract<ConversationActivity, { kind: 'thinking' }>, t: WebMessageTranslator) {
  return {
    title: t(row.active ? 'status.thinking' : 'conv.thinking.label'),
    icon: row.active ? 'loader' : 'check',
    spinning: row.active,
    trailing: !row.active && row.durationMs ? formatDurationMs(row.durationMs) : undefined,
  }
}

function isRunningTool(row: ActivityRow): row is Extract<ActivityRow, { kind: 'tool' }> {
  return row.kind === 'tool' && row.tool.status === 'running'
}

/** Running calls take priority for space, but keep their original position as peers settle. */
export function recentProcessRows(records: Iterable<ProcessRecord | ToolRecord>, maxLines: number): ActivityRow[] {
  const rows: ActivityRow[] = []
  for (const record of records) {
    if (record.kind === 'failure' || record.kind === 'range') continue
    if (record.kind === 'tool' && (record.placement === 'log' || isAnswerPlacement(record.placement))) continue
    if (record.kind === 'text') {
      const text = publicLine(record.text).replace(/^#{1,6}\s+/, '').replace(/\*\*|`/g, '').trim()
      if (!text) continue
      rows.push({ kind: 'note', key: record.key, text })
    } else rows.push(stepActivity(record))
    if (rows.length > maxLines) rows.splice(Math.max(0, rows.findIndex(item => !isRunningTool(item))), 1)
  }
  return rows
}

// Only a dedicated background activity surface can spend spare rows on output.
function withCommandProgress(rows: ActivityRow[], maxLines: number) {
  const running = rows.filter(isRunningTool)
  let budget = Math.min(2, maxLines - running.length)
  const outputs = running.map(row => commandProgress(row.tool, budget))
  const shared = outputs.filter(lines => lines.length).length > 1
  for (const [index, row] of running.entries()) {
    if (!budget) break
    const lines = outputs[index]!.slice(shared ? -1 : -budget)
    rows.splice(rows.indexOf(row) + 1, 0, ...lines)
    budget -= lines.length
  }
  while (rows.length > maxLines) rows.splice(rows.findIndex(row => !isRunningTool(row) && row.kind !== 'output'), 1)
}

export function selectConversationActivity(turn: AssistantTurn | undefined, live: ConversationLive | undefined, maxLines = 1) {
  // A background banner has no separate row for always-visible actions or decisions.
  const rows = recentProcessRows(turn ? turnRecords(turn) : [], maxLines)
  const latest = rows.at(-1)
  const running = rows.findLast(isRunningTool)
  // Only the current-activity line uses a live excerpt. Ordered rows never need the thought body.
  const thought = !running && turn?.segments.findLast(s => s.kind === 'thinking' && s.thinking.active)
  const active = running ?? (thought && thought.kind === 'thinking' ? { kind: 'thinking' as const, ...thought.thinking } : undefined)
  if (maxLines > 1 && running) withCommandProgress(rows, maxLines)
  const content = live?.generation?.message?.content
  const last = content?.at(-1)
  const text = last?.type === 'text' ? last.text : !content ? live?.text : undefined
  const failed = latest?.kind === 'tool' && isToolFailed(latest.tool) &&
    live?.tools.some(tool => tool.callId === latest.tool.callId && tool.status !== 'running')
  const current: ConversationActivity = active ?? (failed && !text?.trim() ? latest : { kind: 'generating', text })
  if (current.kind === 'generating') {
    if (latest?.kind === 'note' && text?.trim()) rows.pop()
    rows.push({ ...current, key: 'generating' })
  }
  return { current, rows: rows.slice(-maxLines) }
}
