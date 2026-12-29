import { errorMessageOf, HelmxError, s, type HelmxPluginContext } from '@helmx/protocol'
import {
  CONVERSATION_ACTIVITY_CAPABILITY_ID, SWARM_PLUGIN_ID, WORKFLOW_PLUGIN_ID,
  type ConversationActivityCapability, type ConversationExecution,
} from '../contracts.js'
import { cid } from './contracts.js'

export const executionSchema = s.object({
  kind: s.enum(['workflow', 'subagent', 'swarm']), id: s.string(), title: s.string(), status: s.enum(['running', 'idle']),
  workId: s.optional(s.string()), revision: s.optional(cid), childConversationIds: s.optional(s.array(cid)), target: s.optional(s.string()),
})

/** A provider is sampled once for the requested conversations. An open board can be idle. */
function collect<K>(ctx: HelmxPluginContext, ids: ReadonlySet<number>, keyOf: (id: number, execution: ConversationExecution) => K | undefined,
  unavailable?: string[], expected: readonly string[] = []) {
  const index = new Map<K, ConversationExecution[]>()
  const providers = ctx.consume<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID)
  for (const id of expected) if (!providers.some(p => p.pluginId === id)) unavailable?.push(id)
  if (!ids.size) return index
  for (const { impl, pluginId } of providers) {
    try {
      for (const { conversationId, execution } of impl.active(ids)) {
        if (!ids.has(conversationId)) continue
        const key = keyOf(conversationId, execution)
        if (key === undefined) continue
        const rows = index.get(key)
        if (rows) rows.push(execution)
        else index.set(key, [execution])
      }
    } catch (error) {
      const reason = `${pluginId}: ${ctx.host.redact(errorMessageOf(error)).slice(0, 240)}`
      if (!unavailable) throw new HelmxError('activity_unavailable', `无法核实在途工作 (${reason})`, 409)
      unavailable.push(reason)
    }
  }
  return index
}

export function conversationExecutions(ctx: HelmxPluginContext, ids: ReadonlySet<number>, unavailable?: string[]) {
  return collect(ctx, ids, id => id, unavailable, [WORKFLOW_PLUGIN_ID, SWARM_PLUGIN_ID])
}

export function workExecutions(ctx: HelmxPluginContext, targets: ReadonlySet<number>, unavailable: string[] = []) {
  return collect(ctx, targets, (_, execution) => execution.workId, unavailable)
}
