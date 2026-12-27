import {
  isPlainObject, MCP_META_TOOL_NAME, parseNonEmptyLocalizedText, pickDefinedFields,
  type ConversationEntry, type PluginUiContribution, type ToolViewSpec,
} from '@helmx/protocol'
import { projectPublicEntry } from './entry-projection.js'

type Obj = Record<string, unknown>
const actionTools = new Set(['run_action', MCP_META_TOOL_NAME, `mcp__helmx__${MCP_META_TOOL_NAME}`])

/** The same priority applies to direct names, MCP aliases and qualified action envelopes. */
export class ReadingTools {
  private readonly views: { pluginId: string; spec: ToolViewSpec }[]
  readonly key: string

  constructor(ui: PluginUiContribution[]) {
    this.views = ui.filter(item => item.surface === 'tool.view')
      .map(({ pluginId, spec }) => ({ pluginId, spec: spec as ToolViewSpec }))
      .sort((a, b) => (b.spec.priority ?? 0) - (a.spec.priority ?? 0))
    this.key = JSON.stringify(this.views)
  }

  match(block: Obj) {
    const name = block.name
    if (typeof name !== 'string') return
    if (name === 'write' || name === 'edit') return 'file'
    if (name === 'ask_user') return 'decision'
    const args = block.arguments ?? block.input
    const actionId = actionTools.has(name) && isPlainObject(args) && !args.describe && !args.discover ? args.actionId : undefined
    const spec = this.views.find(({ pluginId, spec }) => spec.toolNames.includes(name) || (spec.actionId && (
      actionId === `${pluginId}.${spec.actionId}` || spec.toolNames.some(alias => `mcp__helmx__${alias}` === name)
    )))?.spec
    if (spec && (spec.placement === 'record' || spec.placement === 'answer' || spec.placement === 'after-answer' || spec.line?.some(line => line.outcome))) return spec
  }
}

function fileReceipt(msg: Obj) {
  const details = isPlainObject(msg.details) ? msg.details : {}
  const stats = pickDefinedFields(details, 'path', 'nodeId', 'bytesWritten', 'artifactId', 'replaced')
  const diff = isPlainObject(details.diff) ? {
    ...pickDefinedFields(details.diff, 'addedLines', 'removedLines', 'firstChangedLine', 'lineNumbersKnown'), rows: [], truncated: true,
  } : undefined
  return { ...pickDefinedFields(msg, 'role', 'toolCallId', 'toolName', 'timestamp', 'durationMs', 'isError'),
    details: diff ? { ...stats, diff } : stats, truncated: true,
    content: typeof stats.artifactId === 'string' ? `[Artifact] id=${stats.artifactId}` : '',
  }
}

/** Pair within a native assistant round. Call IDs can be reused in later rounds. */
export function retainTools(tools: ReadingTools, call: ConversationEntry, results: ConversationEntry[]) {
  const receipts = results.flatMap(entry => (entry.model ?? []).filter(isPlainObject).map(msg => ({ entry, msg })))
  const kept = new Map<number, ConversationEntry>()
  let visibleTools = 0, truncated = false
  const model = (call.model ?? []).filter(isPlainObject).map(msg => {
    const content: unknown[] = []
    for (const block of Array.isArray(msg.content) ? msg.content : []) {
      if (!isPlainObject(block) || (block.type !== 'toolCall' && block.type !== 'tool_use')) continue
      const index = receipts.findIndex(({ msg }) => msg.toolCallId === (block.id ?? block.callId) && (!msg.toolName || msg.toolName === block.name))
      const receipt = index < 0 ? undefined : receipts.splice(index, 1)[0]
      const view = tools.match(block)
      if (!view) continue
      const success = receipt && !receipt.msg.isError
      const meta = receipt?.msg.details
      if (view === 'file') {
        if (!success) continue
        truncated = true
        const input = block.arguments ?? block.input
        content.push({ type: 'toolCall', name: block.name, id: block.id ?? block.callId,
          arguments: { ...(isPlainObject(input) ? pickDefinedFields(input, 'path') : {}), _truncated: true } })
      } else {
        if (view !== 'decision' && view.placement !== 'record' && !(success && (
          view.placement === 'answer' || view.placement === 'after-answer' ||
          view.line?.some(line => line.outcome && isPlainObject(meta) && parseNonEmptyLocalizedText(meta[line.outcome]))
        ))) continue
        visibleTools++
        content.push(block)
      }
      if (receipt) {
        const { entry, msg } = receipt
        const item = kept.get(entry.id) ?? { ...entry, model: [] }
        item.model!.push(view === 'file' ? fileReceipt(msg) : msg)
        kept.set(entry.id, item)
      }
    }
    return { ...msg, content }
  })
  if (model.some(msg => msg.content.length)) {
    kept.set(call.id, { ...call, model, ...(truncated ? { data: { truncated: true } } : {}) })
  }
  for (const [id, entry] of kept) kept.set(id, projectPublicEntry(entry)!)
  return { kept, visibleTools }
}
