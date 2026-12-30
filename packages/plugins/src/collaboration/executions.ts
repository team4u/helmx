import { errorMessageOf, HelmxError, s, type HelmxPluginContext } from '@helmx/protocol'
import {
  CONVERSATION_ACTIVITY_CAPABILITY_ID, EXECUTION_SOURCE_SCHEMA, SWARM_PLUGIN_ID, WORKFLOW_PLUGIN_ID,
  type ConversationActivityCapability, type ConversationExecution,
} from '../contracts.js'
import { readableExecution } from './access.js'
import { cid } from './contracts.js'

export const executionSchema = s.object({
  kind: s.enum(['workflow', 'subagent', 'swarm']), id: s.string(), title: s.string(), status: s.enum(['running', 'idle']),
  source: s.optional(EXECUTION_SOURCE_SCHEMA), childConversationIds: s.optional(s.array(cid)), target: s.optional(s.string()),
})

/** A provider is sampled once for the requested conversations. An open board can be idle. */
export function conversationExecutions(ctx: HelmxPluginContext, ids: ReadonlySet<number>, unavailable?: string[]) {
  const providers = ctx.consume<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID)
  for (const id of [WORKFLOW_PLUGIN_ID, SWARM_PLUGIN_ID]) if (!providers.some(p => p.pluginId === id)) unavailable?.push(id)
  const index = new Map<number, ConversationExecution[]>()
  if (!ids.size) return index
  for (const { impl, pluginId } of providers) {
    try {
      for (const { conversationId, execution } of impl.active(ids)) {
        if (!ids.has(conversationId) || !readableExecution(ctx, execution)) continue
        const rows = index.get(conversationId)
        if (rows) rows.push(execution)
        else index.set(conversationId, [execution])
      }
    } catch (error) {
      const reason = `${pluginId}: ${ctx.host.redact(errorMessageOf(error)).slice(0, 240)}`
      if (!unavailable) throw new HelmxError('activity_unavailable', `无法核实在途工作 (${reason})`, 409)
      unavailable.push(reason)
    }
  }
  return index
}
