import { isJsonObject, resolveLocalizedText, type HelmxLocale } from '@helmx/protocol/browser'
import { isActionTool } from './timeline-plugins.js'
import type { ToolTrace } from './timeline-model.js'
import { redactDisplayText } from './credential-patterns.js'
import { formatCompactFilePath } from './turn-touched-files.js'
import { isToolFailed, toolLineFields } from './tool-placement.js'

export function hasToolTiming(tool: ToolTrace) {
  return tool.status === 'running' && !tool.isError
    ? tool.startedAt !== undefined && Number.isFinite(tool.startedAt) && tool.startedAt > 0
    : tool.durationMs !== undefined && Number.isFinite(tool.durationMs) && tool.durationMs >= 0
}

// A banner can appear outside the active conversation. Never serialize arbitrary arguments or tool results here.
export function clipLine(line: string) {
  return line.length > 512 ? `${line.slice(0, 511)}…` : line
}

export function publicLine(value: unknown): string {
  if (typeof value !== 'string') return ''
  return clipLine(redactDisplayText(value.trimStart().split(/[\r\n]/, 1)[0]!.trimEnd()).text)
}

export function isCommand(tool: ToolTrace): tool is ToolTrace & { input: { command: string } } {
  return tool.toolName === 'bash' && isJsonObject(tool.input) && typeof tool.input.command === 'string' && !!tool.input.command.trim()
}

export type ToolLineMode = 'full' | 'preview' | 'compact'

/** Native tools have fixed public arguments. Plugin fields are selected only by their tool view. */
export function nativeToolSummary(tool: ToolTrace, mode: ToolLineMode = 'full'): string {
  const input = isJsonObject(tool.input) ? tool.input : undefined
  if (isCommand(tool)) {
    const command = publicLine(tool.input.command)
    if (mode === 'full') return command
    // Repository commands commonly start with the same long working directory.
    return command.replace(/^cd\s+(?:"[^"]+"|'[^']+'|[^;&|]+?)\s*&&\s*(?=\S)/, '')
      .replace(/(\s(?:-e|-c|--eval|--execute)(?:\s+|=))(?![\w./-]+\.[\w-]+$).*$/, '$1…')
  }
  if (isActionTool(tool.toolName)) return publicLine(input?.actionId ?? input?.query)
  switch (tool.toolName) {
    case 'read': case 'write': case 'edit': case 'register_artifact': {
      const path = publicLine(input?.path ?? input?.file_path ?? tool.presentationMeta?.path)
      return mode === 'compact' ? formatCompactFilePath(path) : path
    }
    case 'read_artifact': return publicLine(tool.presentationMeta?.name ?? input?.id)
    case 'load_skill': return publicLine(input?.skillId)
    case 'ask_user': {
      const first = Array.isArray(input?.questions) && input.questions[0]
      return publicLine(isJsonObject(first) ? first.question : input?.title)
    }
    default: return ''
  }
}

export function toolLinePresentation(tool: ToolTrace, locale: HelmxLocale, mode: ToolLineMode = 'full') {
  const error = isToolFailed(tool)
  const { outcome, summary, badge } = toolLineFields(tool)
  const title = outcome ?? tool.toolView?.spec.title
  return {
    title: title ? publicLine(resolveLocalizedText(title, locale)) : tool.toolName,
    summary: summary ? publicLine(resolveLocalizedText(summary, locale)) : nativeToolSummary(tool, mode),
    badge,
    icon: error ? 'x' : tool.status === 'running' ? 'loader' : tool.status === 'done' ? 'check' : 'circle',
    spinning: tool.status === 'running' && !error,
    error,
  }
}
