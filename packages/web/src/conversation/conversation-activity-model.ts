import { MODEL_THINKING_LEVELS, type ConversationLive } from '@helmx/protocol/browser'
import { isStringRecord, type AssistantSegment, type AssistantTurn, type FoldableStep, type ToolTrace } from './timeline-model.js'
import { redactDisplayText } from './credential-patterns.js'
import { formatCompactFilePath } from './turn-touched-files.js'

export type ConversationActivity =
  | { kind: 'tool'; tool: ToolTrace; fileCount?: number }
  | { kind: 'thinking'; text: string; active?: boolean; durationMs?: number }
  | { kind: 'generating'; text?: string }
  | { kind: 'blocked'; text?: string }
  | { kind: 'note'; text: string }
  | { kind: 'output'; toolKey: string; text: string; quietMs?: number }

export type ActivityRow = { key: string } & ConversationActivity
export type ActivityOutput = Extract<ActivityRow, { kind: 'output' }>

export function hasToolTiming(tool: ToolTrace) {
  return tool.status === 'running' && !tool.isError
    ? tool.startedAt !== undefined && Number.isFinite(tool.startedAt) && tool.startedAt > 0
    : tool.durationMs !== undefined && Number.isFinite(tool.durationMs) && tool.durationMs >= 0
}

// A banner can appear outside the active conversation. Never serialize arbitrary arguments or tool results here.
function clipLine(line: string) {
  return line.length > 512 ? `${line.slice(0, 511)}…` : line
}

export function publicLine(value: unknown): string {
  if (typeof value !== 'string') return ''
  return clipLine(redactDisplayText(value.trimStart().split(/[\r\n]/, 1)[0]!.trimEnd()).text)
}

export function activityExcerpt(text: string | undefined): string {
  if (!text) return ''
  const last = redactDisplayText(text).text.trimEnd().split(/[\r\n]/).at(-1)!
  return clipLine(last.trimStart()).replace(/^(?:#{1,6}|[-*])\s+/, '').replace(/\s+/g, ' ')
}

export function isCommand(tool: ToolTrace): tool is ToolTrace & { input: { command: string } } {
  return isStringRecord(tool.input) && typeof tool.input.command === 'string' && !!tool.input.command.trim()
}

function filePath(tool: ToolTrace) {
  const input = isStringRecord(tool.input) ? tool.input : undefined
  return input?.path ?? input?.file_path ?? tool.presentationMeta?.path
}

function fileIdentity(tool: ToolTrace) {
  if (tool.status !== 'done' || tool.isError || tool.toolView || isCommand(tool)) return
  const path = tool.presentationMeta?.path ?? filePath(tool)
  const node = tool.presentationMeta?.nodeId ?? (isStringRecord(tool.input) ? tool.input.nodeId : undefined)
  if (typeof path !== 'string' || !path || (node !== undefined && typeof node !== 'string')) return
  return JSON.stringify([node, path])
}

function toolArguments(tool: ToolTrace) {
  const input = isStringRecord(tool.input) ? tool.input : undefined
  return tool.toolView?.spec.actionId && isStringRecord(input?.input) ? input.input : input
}

export function activityModel(tool: ToolTrace) {
  if (!tool.toolView?.spec.showModel) return undefined
  // A resolved model without an effort must not inherit the requested tier's effort.
  const source = tool.presentationMeta?.model !== undefined ? tool.presentationMeta : toolArguments(tool)
  if (typeof source?.model !== 'string') return undefined
  const { text, status } = redactDisplayText(source.model)
  const model = clipLine(text.trim().split(/[\r\n]/, 1)[0]!)
  if (!model || status !== 'clean') return undefined
  return { model, thinkingLevel: MODEL_THINKING_LEVELS.find(level => level === source?.effort) }
}

export function activityTarget(tool: ToolTrace, compact: boolean): string {
  const input = isStringRecord(tool.input) ? tool.input : undefined
  const command = publicLine(input?.command)
  if (command) {
    // Repository commands commonly start with the same long working directory.
    return command.replace(/^cd\s+(?:"[^"]+"|'[^']+'|[^;&|]+?)\s*&&\s*(?=\S)/, '')
      .replace(/(\s(?:-e|-c|--eval|--execute)(?:\s+|=))(?![\w./-]+\.[\w-]+$).*$/, '$1…')
  }
  const path = publicLine(filePath(tool))
  if (path) return compact ? formatCompactFilePath(path) : path
  if (tool.toolView?.spec.title) {
    const args = toolArguments(tool)
    const target = publicLine(args?.label ?? args?.name ?? args?.title ?? tool.presentationMeta?.label ?? args?.agentType)
    const id = args?.targetConversationId ?? tool.presentationMeta?.targetConversationId
    if (target) return target
    if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) return `#${id}`
  }
  return publicLine(input?.actionId ?? input?.pattern ?? input?.query ?? input?.skillId ?? input?.label ?? input?.name ?? input?.endpoint)
}

// A command may also print a file, a diff or an environment dump. Only preview short progress lines.
const PROGRESS_LINE = /\d\s*(?:%|\/\s*\d|of\s+\d)|(?:^|[\s_-])\d+$|\b(?:pass(?:ed)?|fail(?:ed)?|skipped|running|checking|loading|building|completed|done|progress|success|error|warning)\b|进度|完成|通过|失败|正在|检查中/i
const QUIET_AFTER_MS = 15_000

export function commandProgress(tool: ToolTrace, limit: number, now?: number): ActivityOutput[] {
  if (limit < 1 || tool.status !== 'running' || !isCommand(tool)) return []
  const output: ActivityOutput[] = []
  const last = tool.quietSince
  if (now !== undefined && last !== undefined && last > 0 && now - last >= QUIET_AFTER_MS) {
    output.push({ kind: 'output', key: `${tool.key}:quiet`, toolKey: tool.key, text: '', quietMs: now - last })
  }
  if (!tool.resultText || output.length === limit) return output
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

export function stepActivity(step: FoldableStep): ActivityRow {
  if (step.kind === 'tool') return { kind: 'tool', tool: step.tool, key: step.tool.key }
  const { key, active, responseDurationMs } = step.thinking
  return { kind: 'thinking', key, text: '', active, durationMs: responseDurationMs }
}

function isRunningTool(row: ActivityRow): row is Extract<ActivityRow, { kind: 'tool' }> {
  return row.kind === 'tool' && row.tool.status === 'running'
}

/** Running calls take priority for space, but keep their original position as peers settle. */
export function recentConversationActivity(blocks: readonly AssistantSegment[], maxLines: number, now?: number) {
  const recent: ActivityRow[] = []
  let phase = '', count = 0
  let lastThought: ActivityRow | undefined
  let thinking: Extract<ActivityRow, { kind: 'thinking' }> | undefined
  const trim = () => {
    while (recent.length && recent.length > maxLines) {
      const oldest = recent.findIndex(row => row.kind !== 'output' && !isRunningTool(row))
      recent.splice(Math.max(0, oldest), 1)
    }
  }
  const add = (row: ActivityRow) => {
    recent.push(row)
    trim()
  }
  // Fold adjacent successful file calls only. The first call remains the detail navigation anchor.
  let files: { row: Extract<ActivityRow, { kind: 'tool' }>; paths: Set<string> } | undefined
  const inspect = (tool: ToolTrace) => {
    const previous = files
    files = undefined
    count++
    const field = tool.toolView?.spec.progressField
    if (field && tool.status === 'done' && !tool.isError) {
      phase = publicLine(tool.presentationMeta?.[field])
      return
    }
    const file = maxLines > 1 ? fileIdentity(tool) : undefined
    if (file && previous?.row.tool.toolName === tool.toolName) {
      files = previous
      files.paths.add(file)
      files.row.fileCount = files.paths.size
      return
    }
    const row: ActivityRow = { kind: 'tool', tool, key: tool.key }
    if (file) files = { row, paths: new Set([file]) }
    add(row)
  }
  for (const block of blocks) {
    if (block.kind !== 'tool') files = undefined
    if (block.kind === 'text') {
      const text = publicLine(block.text).replace(/^#{1,6}\s+/, '').replace(/\*\*|`/g, '').trim()
      if (text && text !== phase) add({ kind: 'note', key: block.key, text })
    } else if (block.kind === 'tool') inspect(block.tool)
    else if (block.kind === 'step-group') {
      for (const step of block.steps) {
        if (step.kind === 'tool') inspect(step.tool)
        else {
          files = undefined
          lastThought = stepActivity(step)
          if (step.thinking.active) thinking = { kind: 'thinking', key: step.thinking.key, text: step.thinking.text, active: true }
        }
      }
    }
  }
  const running = recent.filter(isRunningTool)
  const budget = Math.min(2, maxLines - running.length)
  const outputs = running.map(row => commandProgress(row.tool, budget, now))
  const sources = outputs.filter(lines => lines.length).length
  let remaining = budget
  for (const [i, row] of running.entries()) {
    if (!remaining) break
    const lines = outputs[i]!.slice(sources > 1 ? -1 : -remaining)
    recent.splice(recent.indexOf(row) + 1, 0, ...lines)
    remaining -= lines.length
  }
  trim()
  if (!running.length && thinking) add({ ...thinking, text: '' })
  else if (!recent.length && lastThought) add(lastThought)
  const latest = recent.at(-1)
  const active = running.at(-1) ?? thinking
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

export function selectConversationActivity(turn: AssistantTurn | undefined, live: ConversationLive | undefined, maxLines = 1, now?: number) {
  const { rows, active, latest } = recentConversationActivity(turn?.segments ?? [], maxLines, now)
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
