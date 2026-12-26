import type { ConversationLive } from '@helmx/protocol/browser'
import { isSensitiveToolInputKey, isStringRecord, type AssistantTurn, type ToolTrace } from './timeline-model.js'
import type { TurnRenderBlock } from './tool-execution-model.js'
import { containsSensitiveCredentialPattern } from './credential-patterns.js'
import { formatCompactFilePath } from './turn-touched-files.js'

export type ConversationActivity =
  | { kind: 'tool'; tool: ToolTrace }
  | { kind: 'thinking'; text: string }
  | { kind: 'generating'; text?: string }
  | { kind: 'blocked'; text?: string }
  | { kind: 'note'; text: string }
  | { kind: 'output'; toolKey: string; text: string }

export type ActivityRow = { key: string } & ConversationActivity
export type ActivityOutput = Extract<ActivityRow, { kind: 'output' }>

export function hasToolTiming(tool: ToolTrace) {
  return tool.status === 'running' && !tool.isError
    ? tool.startedAt !== undefined && Number.isFinite(tool.startedAt) && tool.startedAt > 0
    : tool.durationMs !== undefined && Number.isFinite(tool.durationMs) && tool.durationMs >= 0
}

// A banner can appear outside the active conversation. Never serialize arbitrary arguments or tool results here.
const AUTH_ARGUMENT = /:\/\/[^/\s]+@|(?:^|\s)(?:-u|--user|-p|--header|-H)(?:\s+|=)\S+:\S+/i
function publicLine(value: unknown): string {
  if (typeof value !== 'string') return ''
  const line = value.slice(0, 1024).trimStart().split(/[\r\n]/, 1)[0]!.trim()
  const fields = line.match(/[\w.-]+(?=["']?[\s:=])/g)
  if (fields?.some(isSensitiveToolInputKey) || containsSensitiveCredentialPattern(line) || AUTH_ARGUMENT.test(line)) return '[REDACTED]'
  return line.length > 512 ? `${line.slice(0, 511)}…` : line
}

export function activityExcerpt(text: string | undefined): string {
  const last = text?.trimEnd().split(/\r?\n/).at(-1)
  return publicLine(last).replace(/^(?:#{1,6}|[-*])\s+/, '').replace(/\s+/g, ' ')
}

export function activityTarget(tool: ToolTrace, compact: boolean): string {
  const input = isStringRecord(tool.input) ? tool.input : undefined
  const command = publicLine(input?.command)
  if (command) {
    // Repository commands commonly start with the same long working directory.
    return command.replace(/^cd\s+(?:"[^"]+"|'[^']+'|[^;&|]+?)\s*&&\s*(?=\S)/, '')
      .replace(/(\s(?:-e|-c|--eval|--execute)(?:\s+|=)).*$/, '$1…')
  }
  const path = publicLine(tool.presentationMeta?.path ?? input?.path ?? input?.file_path)
  if (path) return compact ? formatCompactFilePath(path) : path
  return publicLine(input?.actionId ?? input?.pattern ?? input?.query ?? input?.skillId ?? input?.label ?? input?.name)
}

// A command may also print a file, a diff or an environment dump. Only preview short progress lines.
const PROGRESS_LINE = /\d\s*(?:%|\/\s*\d|of\s+\d)|(?:^|[\s_-])\d+$|\b(?:pass(?:ed)?|fail(?:ed)?|skipped|running|checking|loading|building|completed|done|progress|success|error|warning)\b|进度|完成|通过|失败|正在|检查中/i
function recentOutput(tool: ToolTrace, limit: number): ActivityOutput[] {
  if (limit < 1 || !tool.resultText || !isStringRecord(tool.input) || typeof tool.input.command !== 'string') return []
  if (publicLine(tool.input.command) === '[REDACTED]') return []
  const lines = tool.resultText.slice(-4096).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').split(/[\r\n]/)
  // An external trace can start with the clipped suffix of a sensitive value.
  if (tool.resultText.length > 4096) lines.shift()
  const output: ActivityOutput[] = []
  for (let i = lines.length - 1; i >= 0 && output.length < limit; i--) {
    const line = lines[i]!.trim()
    if (!line || line.length > 200 || /[{};=`"'<>]|\w\(|\w{32}/.test(line) || !PROGRESS_LINE.test(line)) continue
    const text = publicLine(line)
    if (text === '[REDACTED]' || text === output[0]?.text) continue
    // Line numbers reset as the server trims the rolling tail. Surviving rows keep their identity.
    output.unshift({ kind: 'output', key: `${tool.key}:output:${text}`, toolKey: tool.key, text })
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
  const visible = running.slice(-maxLines)
  const budget = Math.min(2, maxLines - visible.length)
  const outputs = visible.map(tool => recentOutput(tool, budget))
  const sources = outputs.filter(lines => lines.length).length
  let remaining = budget
  for (const [i, tool] of visible.entries()) {
    add({ kind: 'tool', tool, key: tool.key })
    if (remaining > 0) {
      const lines = outputs[i]!.slice(sources > 1 ? -1 : -remaining)
      lines.forEach(add)
      remaining -= lines.length
    }
  }
  if (!running.length && thinking) add({ ...thinking, text: '' })
  const latest = recent.at(-1)
  const active: ConversationActivity | undefined = running.length ? { kind: 'tool', tool: running.at(-1)! } : thinking
  return { rows: recent, phase, count, active, latest }
}

/** Fill vacated lines only with progress already seen for the same call. Never read a final result for a preview. */
export function keepSettledOutput(rows: readonly ActivityRow[], seen: readonly ActivityOutput[], reserved: number) {
  if (!seen.length || rows.length >= reserved) return rows
  const filled = rows.slice()
  for (let i = rows.length - 1; i >= 0 && filled.length < reserved; i--) {
    const row = rows[i]!
    if (row.kind !== 'tool' || row.tool.status === 'running') continue
    const output = seen.filter(line => line.toolKey === row.key)
    filled.splice(i + 1, 0, ...output.slice(filled.length - reserved))
  }
  return filled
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
