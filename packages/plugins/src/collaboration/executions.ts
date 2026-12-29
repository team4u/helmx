import { errorMessageOf, HelmxError, s, type HelmxPluginContext, type ProvidedCapability } from '@helmx/protocol'
import type { WorkLedger } from './work-ledger.js'
import {
  CONVERSATION_ACTIVITY_CAPABILITY_ID, EXECUTION_SOURCE_SCHEMA, SWARM_PLUGIN_ID, WORKFLOW_PLUGIN_ID,
  type ConversationActivityCapability, type ConversationExecution,
} from '../contracts.js'
import { cid } from './contracts.js'

export const executionSchema = s.object({
  kind: s.enum(['workflow', 'subagent', 'swarm']), id: s.string(), title: s.string(), status: s.enum(['running', 'idle']),
  source: s.optional(EXECUTION_SOURCE_SCHEMA), workId: s.optional(s.string()), revision: s.optional(cid), childConversationIds: s.optional(s.array(cid)), target: s.optional(s.string()),
})

/** A provider is sampled once for the requested conversations. An open board can be idle. */
function collect<K>(ctx: HelmxPluginContext, ids: ReadonlySet<number>, keyOf: (id: number, execution: ConversationExecution) => K | undefined,
  unavailable?: string[], providers = ctx.consume<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID)) {
  const index = new Map<K, ConversationExecution[]>()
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
  const providers = ctx.consume<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID)
  for (const id of [WORKFLOW_PLUGIN_ID, SWARM_PLUGIN_ID]) if (!providers.some(p => p.pluginId === id)) unavailable?.push(id)
  return collect(ctx, ids, id => id, unavailable, providers)
}

export function workExecutions(ctx: HelmxPluginContext, targets: ReadonlySet<number>, unavailable: string[] = []) {
  return collect(ctx, targets, (_, execution) => execution.workId, unavailable)
}

function boundRuns(ctx: HelmxPluginContext, ledger: WorkLedger, targets: ReadonlySet<number>, errors: string[],
  providers: readonly ProvidedCapability<ConversationActivityCapability>[]) {
  return collect(ctx, targets, (id, { workId }) => workId && ledger.records.get(workId)?.targetConversationId === id ? workId : undefined,
    errors, providers)
}

// Query and commit always read live providers. Missing Swarm affects only work with an outstanding board.
export function sampleWork(ctx: HelmxPluginContext, ledger: WorkLedger, targets: ReadonlySet<number>, unavailable: string[]) {
  const providers = ctx.consume<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID)
  const before = unavailable.length
  const rows = boundRuns(ctx, ledger, targets, unavailable, providers)
  const failed = before !== unavailable.length
  const offline = !providers.some(p => p.pluginId === SWARM_PLUGIN_ID)
  return (workId: string) => {
    const missing = offline && ledger.openBoards.has(workId)
    if (missing && !unavailable.includes(SWARM_PLUGIN_ID)) unavailable.push(SWARM_PLUGIN_ID)
    return { runs: rows.get(workId) ?? [], missing: failed || missing }
  }
}

type Snapshot = { rows: Map<string, ConversationExecution[]>; signatures: Map<string, string>; error?: string }

// Providers enumerate live runs, using the ledger's target index for membership. Diff only those
// runs (including stopped assignments), never the whole ledger or every open work item per badge.
export function watchWorkExecutions(ctx: HelmxPluginContext, ledger: WorkLedger, changed: (ids: string[], children: Set<number>) => void) {
  const snapshots = new Map<ConversationActivityCapability, Snapshot>()
  function refresh(initial = false, doc?: { pluginId: string; name: string }) {
    const providers = ctx.consume<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID)
    const dirty = new Set<string>()
    const children = new Set<number>()
    function invalidate(id: string, runs?: ConversationExecution[]) {
      dirty.add(id)
      for (const run of runs ?? []) for (const child of run.childConversationIds ?? []) children.add(child)
    }
    if (!doc) for (const [provider, previous] of snapshots) if (!providers.some(p => p.impl === provider)) {
      snapshots.delete(provider)
      if (previous.error) dirty.add('')
      for (const [id, runs] of previous.rows) invalidate(id, runs)
    }
    for (const provider of providers) {
      if (doc && (provider.pluginId !== doc.pluginId || !provider.impl.activityDocs.includes(doc.name))) continue
      const previous = snapshots.get(provider.impl)
      const errors: string[] = []
      const rows = boundRuns(ctx, ledger, ledger.targetIds, errors, [provider])
      const error = errors[0]
      if (error !== previous?.error) dirty.add('')
      if (provider.pluginId === SWARM_PLUGIN_ID && !error) {
        for (const id of ledger.openBoards) if (!rows.has(id)) dirty.add(id)
        ledger.reconcileBoards(rows)
      }
      const signatures = new Map<string, string>()
      for (const [id, runs] of rows) {
        const signature = JSON.stringify(runs)
        signatures.set(id, signature)
        // Keep the prior child list even if a provider mutates its live arrays in place.
        const prior = previous?.rows.get(id)
        if (prior && signature === previous?.signatures.get(id)) rows.set(id, prior)
        else {
          rows.set(id, structuredClone(runs))
          invalidate(id, prior)
          invalidate(id, runs)
        }
      }
      if (previous) for (const [id, runs] of previous.rows) if (!rows.has(id)) invalidate(id, runs)
      snapshots.set(provider.impl, { rows, signatures, error })
    }
    if (!initial && dirty.size) changed([...dirty], children)
  }
  return {
    refresh,
    projected(workId: string) {
      const runs: ConversationExecution[] = []
      for (const { rows } of snapshots.values()) runs.push(...rows.get(workId) ?? [])
      return runs
    },
    clear: () => snapshots.clear(),
  }
}
