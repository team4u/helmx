import type { WebMessageTranslator } from '../i18n/catalog.js'
import { toolRowView, type ToolTrace } from './timeline-model.js'
import type { TurnRenderBlock } from './tool-execution-model.js'
import { formatCompactFilePath } from './turn-touched-files.js'

/** Standalone rows own navigation, approvals and live plugin subscriptions even when the log is closed. */
export function splitProcess(blocks: readonly TurnRenderBlock[], terminalFailureKey?: string) {
  const records: TurnRenderBlock[] = []
  const visible: TurnRenderBlock[] = []
  for (const block of blocks) {
    const standalone = block.kind === 'tool-batch' || (block.kind === 'tool' &&
      (toolRowView(block.tool)?.spec.placement ?? 'process') === 'process')
    if (standalone || (block.kind === 'failure' && block.key === terminalFailureKey)) visible.push(block)
    else records.push(block)
  }
  return { records, visible }
}

function shortLine(text: string): string {
  return text.slice(0, 320).trim().split('\n', 1)[0]!.replace(/^#{1,6}\s+/, '').replace(/\*\*|`/g, '').trim()
}

function toolLabel(tool: ToolTrace) {
  // Do not expose raw arguments, source or command lines in the collapsed log.
  const path = tool.presentationMeta?.path ?? (typeof tool.input === 'object' && tool.input && 'path' in tool.input ? tool.input.path : undefined)
  const target = typeof path === 'string' ? formatCompactFilePath(path) : ''
  return target ? `${tool.toolName} · ${target}` : tool.toolName
}

/** Reuse public progress and trace facts. Never infer a successful outcome from the command name. */
export function processPreview(blocks: readonly TurnRenderBlock[], backgroundCount: number, t: WebMessageTranslator): string[] {
  let progress = '', step: string | undefined, running: ToolTrace | undefined, latest: ToolTrace | undefined
  const inspect = (tool: ToolTrace) => {
    if (tool.status === 'running') running = tool
    else if (tool.status === 'done' && !tool.isError) {
      const field = tool.toolView?.spec.progressField
      if (field) {
        const title = tool.presentationMeta?.[field]
        step = typeof title === 'string' ? shortLine(title) : undefined
      } else latest = tool
    }
  }
  for (const block of blocks) {
    if (block.kind === 'text') progress = shortLine(block.text) || progress
    if (block.kind === 'tool') inspect(block.tool)
    if (block.kind === 'step-group') for (const item of block.steps) if (item.kind === 'tool') inspect(item.tool)
  }
  const activity = backgroundCount > 0 ? t('conv.turn.backgroundActive', { count: backgroundCount })
    : running ? t('conv.turn.toolActive', { tool: toolLabel(running) })
    : latest ? t('conv.turn.toolFinished', { tool: toolLabel(latest) }) : undefined
  return [...new Set([progress, step, activity].filter((line): line is string => !!line))].slice(0, 2)
}
