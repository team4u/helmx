import { HelmxError, compareCodeUnit, pickDefinedFields, type ConversationTrackingDoc, type DraftScope, type HelmxPluginContext } from '@helmx/protocol'
import { compactOneLine } from '../search-utils.js'
import { getConversationOrUndefined } from '../shared-helpers.js'
import { sameScope, scopeProvider, type ConversationReport, type Coordination, type ScopeProvider } from './contracts.js'
import type { DispatchList, DispatchQuery } from './dispatch-actions.js'
import { active, identity, involvesScope, latestReport, reportHistory, status, unfinished, type Dispatch, type DispatchLedger } from './dispatch-ledger.js'
import { assignedOwner, assignedScope, type DispatchScope } from './dispatch-scope.js'
import { workExecutions, type createWorkIndex } from './work-index.js'

// Scope membership is cached only for one query. Historical sources may have been deleted.
function resultFilter(ctx: HelmxPluginContext, afterResult: DispatchQuery['afterResult']) {
  const owners = new Map<string, ScopeProvider | undefined>()
  const members = new Map<string, boolean>()
  function validEndpoint(id: number, origin: DraftScope | undefined, source = false) {
    const key = JSON.stringify([origin?.pluginId, origin?.id, id, source])
    if (!members.has(key)) {
      const conversation = getConversationOrUndefined(ctx.host, id)
      let valid = conversation ? conversation.parentConversationId === undefined : source
      if (valid && origin) {
        const group = JSON.stringify([origin.pluginId, origin.id])
        if (!owners.has(group)) {
          const owner = scopeProvider(ctx, origin.pluginId)?.impl
          owners.set(group, owner?.get(origin.id)?.id === origin.id ? owner : undefined)
        }
        const owner = owners.get(group)
        valid = !!owner && (!conversation || owner.rootScopeId(id) === origin.id)
      }
      members.set(key, valid)
    }
    return members.get(key)
  }
  return (task: Dispatch) => {
    if (status(task) !== 'result') return false
    const resultAt = task.reports.at(-1)!.createdAt
    if (afterResult && (resultAt > afterResult.createdAt || (resultAt === afterResult.createdAt && task.dispatchId <= afterResult.dispatchId))) return false
    return validEndpoint(assignedOwner(task), assignedScope(task), true)
      && validEndpoint(task.targetConversationId, task.scope ?? task.targetScope)
  }
}

export function createDispatchQueries(
  ctx: HelmxPluginContext, ledger: DispatchLedger, index: ReturnType<typeof createWorkIndex>,
  directory: DispatchScope, assertRunning: () => void,
) {
  function list(input: DispatchQuery): DispatchList {
    const { scope, dispatchId, sourceConversationId, targetConversationId, orderBy, preview, afterResult, offset = 0, limit = 30 } = input
    const results = orderBy === 'resultAt'
    if ((!results && (preview || afterResult)) || (afterResult && offset)) {
      throw new HelmxError('validation_error', 'Use preview and afterResult with orderBy=resultAt. Choose afterResult or offset.', 400)
    }
    const eligible = results && resultFilter(ctx, afterResult)
    const item = dispatchId && ledger.records.get(dispatchId)
    const candidates = dispatchId ? (item ? [item] : []) : [...ledger.records.values()]
    const matches = candidates.filter(t => (!scope || involvesScope(t, scope))
      && (!sourceConversationId || t.sourceConversationId === sourceConversationId) && (!targetConversationId || t.targetConversationId === targetConversationId)
      && (!eligible || eligible(t)))
    if (!limit) return { total: matches.length, dispatches: [] }
    matches.sort((a, b) => results
      ? b.reports.at(-1)!.createdAt - a.reports.at(-1)!.createdAt || compareCodeUnit(a.dispatchId, b.dispatchId)
      : b.createdAt - a.createdAt)
    const page = matches.slice(offset, offset + limit)
    const executions = !preview && workExecutions(ctx, new Set(page.map(task => task.targetConversationId)))
    const dispatches = page.map(task => {
      const details = executions && index.view(task, executions.get(task.dispatchId) ?? [])
      const owner = details || index.ownership(task)
      const history = results ? task.reports.slice(-1) : ledger.history(task)
      const issues = !results && ledger.deliveryIssues(task, history)
      const reports = history.map(report => ({
        ...reportHistory(report), ...(report.askKey && { automaticAsk: true as const }),
        ...(preview && { summary: compactOneLine(report.summary, 180) ?? '' }),
      }))
      return {
        ...identity(task), revision: task.revision, title: task.title, text: preview ? compactOneLine(task.text, 100) ?? '' : task.text, createdAt: task.createdAt,
        ...pickDefinedFields(task, 'local', 'parentWorkId', 'decision', 'sourceScope', 'targetScope', 'sourceEntryId', 'independent', 'submissionId', 'turnEnded', 'error'),
        ownerVersion: owner.ownerVersion, ...pickDefinedFields(owner, 'ownerConversationId', 'ownerScope'),
        ...(details && { changes: ledger.changes(task), ...pickDefinedFields(details, 'phase', 'operations', 'ask', 'next', 'notification', 'summary', 'requiresUser', 'executionFailed') }),
        ...(issues && issues.length && { deliveryIssues: issues }),
        status: ledger.visibleStatus(task), reports,
      }
    })
    return { total: matches.length, dispatches }
  }

  function pending(task: Dispatch) {
    if (ledger.outbox.has(task)) return true
    if (!unfinished(task) || directory.placement(task) === 'moved') return false
    return task.state === 'sending' || task.state === 'pending' || !directory.exists(task.targetConversationId)
  }

  const coordination: Coordination & { projection(): ConversationTrackingDoc['work'] } = {
    projection() {
      const items = [...ledger.open].filter(directory.allowed)
      const runs = workExecutions(ctx, new Set(items.map(t => t.targetConversationId)))
      return items.map(t => {
        const { workId, title, sourceConversationId, targetConversationId, phase, updatedAt, ...rest } = index.view(t, runs.get(t.dispatchId) ?? [])
        const result = phase === 'review' ? latestReport(t) : undefined
        return {
          workId, title, sourceConversationId, targetConversationId, phase, updatedAt,
          ...((rest.requiresUser || phase === 'blocked' || phase === 'uncertain' || phase === 'waiting' && !rest.ask) && { summary: rest.summary }),
          ...pickDefinedFields(rest, 'executionFailed', 'requiresUser', 'ownerConversationId', 'ask', 'scope', 'sourceScope', 'targetScope', 'ownerScope', 'submissionId'),
          ...(result?.kind === 'result' && result.entryId && { resultEntryId: result.entryId }),
        }
      })
    },
    needsAttention(id, scope, executions) {
      assertRunning()
      for (const task of ledger.byTarget.get(id) ?? []) {
        if (!unfinished(task) || (scope && !sameScope(task.scope ?? task.targetScope, scope))) continue
        if (!directory.allowed(task)) continue
        const work = index.view(task, executions?.filter(e => e.workId === task.dispatchId))
        if (work.requiresUser || work.executionFailed) return true
      }
      return false
    },
    pending(id) {
      assertRunning()
      return [...ledger.records.values()].some(t => pending(t) && (t.targetConversationId === id || assignedOwner(t) === id))
    },
    instruction(id) {
      assertRunning()
      return index.context(id)
    },
    latest(id, scope) {
      assertRunning()
      let latest: ConversationReport | undefined
      let blocker: ConversationReport | undefined
      for (const task of ledger.byTarget.get(id) ?? []) {
        if (scope && !sameScope(task.scope ?? task.targetScope, scope)) continue
        const last = latestReport(task)
        if (task.state === 'closed') continue
        if (last?.kind === 'blocked') {
          if (!active(task) || !ledger.currentBlocker(task, last)) continue
          if (!blocker || last.createdAt > blocker.createdAt) blocker = last
        }
        if (last && (!latest || last.createdAt >= latest.createdAt)) latest = last
      }
      latest = blocker ?? latest
      if (!latest) return undefined
      const { kind, summary, createdAt, entryId } = latest
      return { kind, summary, createdAt, ...(entryId !== undefined ? { entryId } : {}) }
    },
  }
  return { list, coordination }
}
