import {
  HelmxError, MCP_META_TOOL_NAME, checkSchema, isJsonObject, s, type ConversationEntry, type HelmxPluginContext, type Infer,
} from '@helmx/protocol'
import { COLLABORATION_PLUGIN_ID, cid, scopeSchema } from './contracts.js'

export const DISCUSSION_TOOL = 'collaboration_suggest_discussion'
export const DISCUSSION_ACTION = 'suggest_discussion'
export const anchorFields = {
  sourceEntryId: s.optional(cid),
  sourceCallId: s.optional(s.string({ pattern: /^[^\s\x00-\x1f\x7f]+$/, maxLength: 256 })),
}
const schema = s.object({ ...anchorFields, targetScope: s.optional(scopeSchema), recipientId: s.optional(cid), targetMain: s.optional(s.literal(true)) })
export type Anchor = Pick<Infer<typeof schema>, keyof typeof anchorFields>
const invalid = () => new HelmxError('discussion_anchor_invalid', '无法核实来源位置，请重新选择讨论建议。', 409)

export function referenceId(base: string, { sourceEntryId, sourceCallId, targetScope, recipientId, targetMain }: Infer<typeof schema>) {
  return sourceEntryId || sourceCallId || targetScope ? `${base}/${JSON.stringify({ sourceEntryId, sourceCallId, targetScope, recipientId, targetMain })}` : base
}

export function readAnchor(base: string, id: string): Infer<typeof schema> {
  if (id === base) return {}
  let anchor: unknown
  try { anchor = JSON.parse(id.slice(base.length + 1)) } catch { throw invalid() }
  if (!checkSchema(schema, anchor) || (anchor.recipientId && !anchor.targetScope) || (anchor.targetMain && !anchor.recipientId)
    || id !== referenceId(base, anchor)) throw invalid()
  return anchor
}

export async function readEntry(ctx: HelmxPluginContext, conversationId: number, entryId: number) {
  const entry = await ctx.host.invokeAction('core:conversations', 'entry', { conversationId, entryId }) as ConversationEntry
  if (entry?.id !== entryId) throw invalid()
  return entry
}

function suggestion(name: unknown, args: unknown) {
  if (typeof name !== 'string') return false
  const tool = name.replace(/^mcp__helmx__/, '')
  return tool === DISCUSSION_TOOL || ((tool === 'run_action' || tool === MCP_META_TOOL_NAME)
    && isJsonObject(args) && args.actionId === `${COLLABORATION_PLUGIN_ID}.${DISCUSSION_ACTION}` && !args.describe && !args.discover)
}

function containsCall(entry: ConversationEntry, callId: string) {
  return entry.model?.some(message => {
    if (!isJsonObject(message)) return false
    if (message.role === 'toolResult' || message.role === 'tool') return message.toolCallId === callId && !message.isError && suggestion(message.toolName, undefined)
    return message.role === 'assistant' && Array.isArray(message.content) && message.content.some(block =>
      isJsonObject(block) && (block.type === 'toolCall' || block.type === 'tool_use') && (block.id ?? block.callId) === callId
      && suggestion(block.name, block.arguments ?? block.input))
  })
}

// External providers keep their tool calls in public per-conversation trace documents.
async function externalCall(ctx: HelmxPluginContext, conversationId: number, callId: string, entry?: ConversationEntry) {
  const catalog = await ctx.host.listModels()
  const seen = new Set<string>()
  for (const { turnTrace } of [...catalog.models, ...catalog.modelTiers ?? []]) {
    if (!turnTrace) continue
    const { pluginId, archiveDoc, liveDoc } = turnTrace
    for (const name of [archiveDoc, liveDoc]) {
      const key = `${pluginId}/${name}`
      if (seen.has(key)) continue
      seen.add(key)
      const doc = await ctx.host.invokeAction('core:plugins', 'doc', { pluginId, name, conversationId })
      if (!isJsonObject(doc) || !isJsonObject(doc.value)) continue
      const turns = Array.isArray(doc.value.turns) ? doc.value.turns : [doc.value.activeTurn]
      for (const turn of turns) {
        if (!isJsonObject(turn) || !Array.isArray(turn.toolSteps)) continue
        if (entry && (turn.assistantEntryId !== undefined ? turn.assistantEntryId !== entry.id
          : entry.kind !== 'pi.assistant' || !entry.taskId || turn.taskId !== entry.taskId)) continue
        if (turn.toolSteps.some(step => isJsonObject(step) && step.callId === callId && step.status === 'done' && !step.isError && suggestion(step.toolName, step.input))) return true
      }
    }
  }
  return false
}

export async function verifyAnchor(ctx: HelmxPluginContext, id: number, { sourceEntryId, sourceCallId }: Anchor): Promise<Anchor> {
  const entry = sourceEntryId ? await readEntry(ctx, id, sourceEntryId) : undefined
  if (sourceCallId) {
    // Call-only references have no direct entry lookup. Pin a native match so it can age out of the recent page.
    const entries = entry ? [entry] : (await ctx.host.getConversationDetail(id, { limit: 60, view: 'full' })).entries
    const match = entries.find(e => containsCall(e, sourceCallId))
    if (match) sourceEntryId = match.id
    else if (!await externalCall(ctx, id, sourceCallId, entry)) throw invalid()
  }
  return { ...(sourceEntryId && { sourceEntryId }), ...(sourceCallId && { sourceCallId }) }
}
