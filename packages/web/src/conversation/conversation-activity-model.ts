import type { ConversationLive } from '@helmx/protocol/browser'
import { isStringRecord, type AssistantTurn, type ToolTrace } from './timeline-model.js'
import type { TurnRenderBlock } from './tool-execution-model.js'
import { formatCompactFilePath } from './turn-touched-files.js'

export type ConversationActivity =
  | { kind: 'tool'; tool: ToolTrace }
  | { kind: 'thinking'; text: string }
  | { kind: 'generating'; text?: string }
  | { kind: 'blocked'; text?: string }
  | { kind: 'note' | 'output'; text: string }

export type ActivityRow = { key: string } & ConversationActivity

export function hasToolTiming(tool: ToolTrace) {
  return tool.status === 'running' && !tool.isError
    ? tool.startedAt !== undefined && Number.isFinite(tool.startedAt) && tool.startedAt > 0
    : tool.durationMs !== undefined && Number.isFinite(tool.durationMs) && tool.durationMs >= 0
}

// A banner can appear outside the active conversation. Never serialize arbitrary arguments or tool results here.
const SENSITIVE_LINE = /(?:token|passwd|password|secret|api[_-]?key|access[_-]?key|authorization|cookie|private[_-]?key)["']?\s*(?:[:=]|\s)|\bbearer\s|:\/\/[^/\s]+@|-----BEGIN .*PRIVATE KEY|\b(?:sk-|gh[pousr]_)[\w-]{12,}/i
function publicLine(value: unknown): string {
  if (typeof value !== 'string') return ''
  const line = value.trimStart().slice(0, 512).split(/[\r\n]/, 1)[0]!.trim()
  return SENSITIVE_LINE.test(line) ? '[REDACTED]' : line
}

export function activityTarget(tool: ToolTrace, compact: boolean): string {
  const input = isStringRecord(tool.input) ? tool.input : undefined
  const command = publicLine(input?.command)
  if (command) {
    // Repository commands commonly start with the same long working directory.
    return command.replace(/^cd\s+(?:"[^"]+"|'[^']+'|[^;&|]+?)\s*&&\s*(?=\S)/, '')
      .replace(/(\s(?:-e|-c|--eval)\s+)["'].*$/, '$1…')
  }
  const path = publicLine(tool.presentationMeta?.path ?? input?.path ?? input?.file_path)
  if (path) return compact ? formatCompactFilePath(path) : path
  return publicLine(input?.actionId ?? input?.pattern ?? input?.query ?? input?.skillId ?? input?.label ?? input?.name)
}

function recentOutput(tool: ToolTrace, limit: number): ActivityRow[] {
  if (!tool.resultText || limit < 1) return []
  // Keep the hot path bounded even for large external traces and terminal progress redraws.
  const lines = tool.resultText.slice(-4096).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').split(/[\r\n]/)
  const output: ActivityRow[] = []
  for (let i = lines.length - 1; i >= 0 && output.length < limit; i--) {
    const text = publicLine(lines[i])
    if (text) output.unshift({ kind: 'output', key: `${tool.key}:output:${i}`, text })
  }
  return output
}

/** Keep active operations on screen even when a newer parallel call has already finished. */
export function recentConversationActivity(blocks: readonly TurnRenderBlock[], maxLines: number) {
  const recent: ActivityRow[] = []
  const running: ToolTrace[] = []
  let phase = '', count = 0
  let thinking: Extract<ActivityRow, { kind: 'thinking' }> | undefined
  const add = (row: ActivityRow) => {
    if (recent.length === maxLines) recent.shift()
    recent.push(row)
  }
  const inspect = (tool: ToolTrace) => {
    const field = tool.toolView?.spec.progressField
    if (field && tool.status === 'done' && !tool.isError) {
      phase = publicLine(tool.presentationMeta?.[field])
      return
    }
    count++
    if (tool.status === 'running') running.push(tool)
    else add({ kind: 'tool', tool, key: tool.key })
  }
  for (const block of blocks) {
    if (block.kind === 'text') {
      const text = publicLine(block.text).replace(/^#{1,6}\s+/, '').replace(/\*\*|`/g, '').trim()
      if (text && text !== phase) add({ kind: 'note', key: block.key, text })
    } else if (block.kind === 'tool') inspect(block.tool)
    else if (block.kind === 'tool-batch') block.tools.forEach(inspect)
    else if (block.kind === 'step-group') {
      for (const step of block.steps) {
        if (step.kind === 'tool') inspect(step.tool)
        else if (step.thinking.active) thinking = { kind: 'thinking', key: step.thinking.key, text: step.thinking.text }
      }
    }
  }
  const outputOwner = running.findLast(tool => !!tool.resultText)
  for (const tool of running.slice(-maxLines)) {
    add({ kind: 'tool', tool, key: tool.key })
    if (tool === outputOwner) recentOutput(tool, Math.min(2, maxLines - running.length)).forEach(add)
  }
  if (!running.length && thinking) add({ ...thinking, text: '' })
  const latest = recent.at(-1)
  const active: ConversationActivity | undefined = running.length ? { kind: 'tool', tool: running.at(-1)! } : thinking
  return { rows: recent, phase, count, runningCount: running.length, active, latest }
}

export function selectConversationActivity(turn: AssistantTurn | undefined, live: ConversationLive | undefined, maxLines = 1) {
  const { rows, active, latest } = recentConversationActivity(turn?.segments ?? [], maxLines)
  const content = live?.generation?.message?.content
  const last = content?.at(-1)
  const text = last?.type === 'text' ? last.text : !content ? live?.text : undefined
  const failed = latest?.kind === 'tool' && (latest.tool.isError || latest.tool.status === 'error') &&
    live?.tools.some(tool => tool.callId === latest.tool.callId && tool.status !== 'running')
  const current: ConversationActivity = active ?? (failed && !text?.trim() ? latest : { kind: 'generating', text })
  if (current.kind === 'generating') {
    if (latest?.kind === 'note' && text?.trim()) rows.pop()
    rows.push({ ...current, key: 'generating' })
  }
  return { current, rows: rows.slice(-maxLines) }
}
